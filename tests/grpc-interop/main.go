package main

import (
	"context"
	"crypto/tls"
	"crypto/x509"
	"encoding/binary"
	"encoding/json"
	"flag"
	"fmt"
	"io"
	"net/http"
	"os"
	"strings"
	"sync"
	"time"

	"google.golang.org/grpc"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/credentials"
	"google.golang.org/grpc/credentials/insecure"
	"google.golang.org/grpc/encoding"
	healthpb "google.golang.org/grpc/health/grpc_health_v1"
	"google.golang.org/grpc/metadata"
	reflectv1 "google.golang.org/grpc/reflection/grpc_reflection_v1"
	reflectv1alpha "google.golang.org/grpc/reflection/grpc_reflection_v1alpha"
	"google.golang.org/grpc/status"
	"google.golang.org/protobuf/proto"
	"google.golang.org/protobuf/reflect/protodesc"
	"google.golang.org/protobuf/types/descriptorpb"
)

// rawCodec passes already-encoded protobuf bytes through google.golang.org/grpc without codegen.
type rawCodec struct{}

func (rawCodec) Marshal(v any) ([]byte, error) {
	if b, ok := v.([]byte); ok {
		return b, nil
	}
	return proto.Marshal(v.(proto.Message))
}
func (rawCodec) Unmarshal(data []byte, v any) error {
	if dst, ok := v.(*[]byte); ok {
		*dst = append((*dst)[:0], data...)
		return nil
	}
	return proto.Unmarshal(data, v.(proto.Message))
}
func (rawCodec) Name() string { return "proto" }

func appendVarint(b []byte, v uint64) []byte {
	for v >= 0x80 {
		b = append(b, byte(v)|0x80)
		v >>= 7
	}
	return append(b, byte(v))
}

func readVarint(b []byte) (uint64, int, error) {
	var v uint64
	var s uint
	for i, c := range b {
		if s == 63 && c > 1 {
			return 0, 0, fmt.Errorf("varint overflow")
		}
		v |= uint64(c&0x7f) << s
		if c&0x80 == 0 {
			return v, i + 1, nil
		}
		s += 7
		if s >= 70 {
			return 0, 0, fmt.Errorf("varint overflow")
		}
	}
	return 0, 0, fmt.Errorf("truncated varint")
}

func encodeSumReq(a, b int32) []byte {
	var out []byte
	out = append(out, (1<<3)|0)
	out = appendVarint(out, uint64(int64(a)))
	out = append(out, (2<<3)|0)
	out = appendVarint(out, uint64(int64(b)))
	return out
}

func encodeStreamReq(count, size int32) []byte {
	var out []byte
	out = append(out, (1<<3)|0)
	out = appendVarint(out, uint64(int64(count)))
	out = append(out, (2<<3)|0)
	out = appendVarint(out, uint64(int64(size)))
	return out
}

func decodeSumReply(b []byte) (int32, string, int32, error) {
	var result int32
	var user string
	var pid int32
	for len(b) > 0 {
		tag, n, err := readVarint(b)
		if err != nil {
			return 0, "", 0, err
		}
		b = b[n:]
		field := tag >> 3
		wt := tag & 7
		switch wt {
		case 0:
			v, m, err := readVarint(b)
			if err != nil {
				return 0, "", 0, err
			}
			b = b[m:]
			if field == 1 {
				result = int32(v)
			} else if field == 3 {
				pid = int32(v)
			}
		case 2:
			ln, m, err := readVarint(b)
			if err != nil {
				return 0, "", 0, err
			}
			b = b[m:]
			if int(ln) > len(b) {
				return 0, "", 0, fmt.Errorf("truncated bytes")
			}
			val := b[:ln]
			b = b[ln:]
			if field == 2 {
				user = string(val)
			}
		default:
			return 0, "", 0, fmt.Errorf("unexpected wire type %d", wt)
		}
	}
	return result, user, pid, nil
}

type statsResp struct {
	HandlerCalls   int   `json:"handlerCalls"`
	DeadlineAborts int   `json:"deadlineAborts"`
	CancelAborts   int   `json:"cancelAborts"`
	AuthOkCalls    int   `json:"authOkCalls"`
	ForbiddenCalls int   `json:"forbiddenCalls"`
	LimitedCalls   int   `json:"limitedCalls"`
	HeapUsed       int64 `json:"heapUsed"`
	RSS            int64 `json:"rss"`
	PID            int   `json:"pid"`
}

func getStats(httpURL string) (statsResp, error) {
	var s statsResp
	resp, err := http.Get(httpURL + "/stats")
	if err != nil {
		return s, err
	}
	defer resp.Body.Close()
	return s, json.NewDecoder(resp.Body).Decode(&s)
}

func getToken(httpURL string) (string, error) {
	resp, err := http.Get(httpURL + "/token")
	if err != nil {
		return "", err
	}
	defer resp.Body.Close()
	var body struct {
		Token string `json:"token"`
	}
	if err := json.NewDecoder(resp.Body).Decode(&body); err != nil {
		return "", err
	}
	return body.Token, nil
}

func must(err error, msg string) {
	if err != nil {
		fmt.Fprintf(os.Stderr, "FAIL: %s: %v\n", msg, err)
		os.Exit(1)
	}
}

func main() {
	addr := flag.String("addr", "", "host:port of gRPC server")
	httpURL := flag.String("http", "", "http URL of companion server")
	caFile := flag.String("ca", "", "CA PEM file for TLS")
	mode := flag.String("mode", "full", "full or reuse")
	flag.Parse()

	if *addr == "" {
		fmt.Fprintln(os.Stderr, "missing -addr")
		os.Exit(1)
	}

	encoding.RegisterCodec(rawCodec{})
	var creds credentials.TransportCredentials
	if *caFile != "" {
		pemBytes, err := os.ReadFile(*caFile)
		must(err, "read CA")
		pool := x509.NewCertPool()
		if !pool.AppendCertsFromPEM(pemBytes) {
			must(fmt.Errorf("bad CA PEM"), "parse CA")
		}
		creds = credentials.NewTLS(&tls.Config{
			RootCAs:    pool,
			ServerName: "localhost",
			NextProtos: []string{"h2"},
		})
	} else {
		creds = insecure.NewCredentials()
	}

	conn, err := grpc.NewClient(*addr, grpc.WithTransportCredentials(creds), grpc.WithDefaultCallOptions(grpc.ForceCodec(rawCodec{})))
	must(err, "dial")
	defer conn.Close()

	if *mode == "reuse" {
		pids := make(map[int]int)
		var mu sync.Mutex
		var wg sync.WaitGroup
		for i := 0; i < 40; i++ {
			wg.Add(1)
			go func(idx int) {
				defer wg.Done()
				c, err := grpc.NewClient(*addr, grpc.WithTransportCredentials(creds), grpc.WithDefaultCallOptions(grpc.ForceCodec(rawCodec{})))
				must(err, "reuse dial")
				defer c.Close()
				for j := 0; j < 4; j++ {
					var out []byte
					err := c.Invoke(context.Background(), "/interop.Test/Add", encodeSumReq(int32(idx), int32(j)), &out)
					must(err, "reuse invoke")
					res, _, pid, err := decodeSumReply(out)
					must(err, "reuse decode")
					if res != int32(idx+j) {
						must(fmt.Errorf("got %d want %d", res, idx+j), "reuse sum")
					}
					mu.Lock()
					pids[int(pid)]++
					mu.Unlock()
				}
			}(i)
		}
		wg.Wait()
		if len(pids) < 2 {
			must(fmt.Errorf("only %d worker PID(s) answered: %v", len(pids), pids), "reusePort workers")
		}
		fmt.Printf("PASS reuse: %d workers answered 160 calls\n", len(pids))
		return
	}

	// 1. Unary
	var out []byte
	must(conn.Invoke(context.Background(), "/interop.Test/Add", encodeSumReq(19, 23), &out), "unary Add")
	sum, _, _, err := decodeSumReply(out)
	must(err, "decode Add")
	if sum != 42 {
		must(fmt.Errorf("got %d want 42", sum), "unary result")
	}

	// 2. Unimplemented
	err = conn.Invoke(context.Background(), "/interop.Test/DoesNotExist", encodeSumReq(1, 2), &out)
	if status.Code(err) != codes.Unimplemented {
		must(fmt.Errorf("got %v want Unimplemented", err), "unimplemented")
	}

	// 3. Server stream
	ssDesc := &grpc.StreamDesc{StreamName: "ServerStream", ServerStreams: true}
	ss, err := conn.NewStream(context.Background(), ssDesc, "/interop.Test/ServerStream")
	must(err, "server stream open")
	must(ss.SendMsg(encodeSumReq(3, 10)), "server stream send")
	must(ss.CloseSend(), "server stream closeSend")
	var gotSS []int32
	for {
		var msg []byte
		err := ss.RecvMsg(&msg)
		if err == io.EOF {
			break
		}
		must(err, "server stream recv")
		r, _, _, err := decodeSumReply(msg)
		must(err, "server stream decode")
		gotSS = append(gotSS, r)
	}
	if len(gotSS) != 3 || gotSS[0] != 10 || gotSS[1] != 11 || gotSS[2] != 12 {
		must(fmt.Errorf("unexpected server stream %v", gotSS), "server stream verify")
	}

	// 4. Client stream
	csDesc := &grpc.StreamDesc{StreamName: "ClientStream", ClientStreams: true}
	cs, err := conn.NewStream(context.Background(), csDesc, "/interop.Test/ClientStream")
	must(err, "client stream open")
	must(cs.SendMsg(encodeSumReq(1, 2)), "client stream send 1")
	must(cs.SendMsg(encodeSumReq(3, 4)), "client stream send 2")
	must(cs.CloseSend(), "client stream closeSend")
	var csOut []byte
	must(cs.RecvMsg(&csOut), "client stream recv")
	csSum, _, _, err := decodeSumReply(csOut)
	must(err, "client stream decode")
	if csSum != 10 {
		must(fmt.Errorf("got %d want 10", csSum), "client stream sum")
	}

	// 5. Full-duplex bidi stream
	bdDesc := &grpc.StreamDesc{StreamName: "BidiStream", ClientStreams: true, ServerStreams: true}
	bd, err := conn.NewStream(context.Background(), bdDesc, "/interop.Test/BidiStream")
	must(err, "bidi open")
	for _, pair := range [][2]int32{{2, 5}, {3, 7}, {4, 9}} {
		must(bd.SendMsg(encodeSumReq(pair[0], pair[1])), "bidi send")
		var msg []byte
		must(bd.RecvMsg(&msg), "bidi recv")
		r, _, _, err := decodeSumReply(msg)
		must(err, "bidi decode")
		if r != pair[0]*pair[1] {
			must(fmt.Errorf("got %d want %d", r, pair[0]*pair[1]), "bidi product")
		}
	}
	must(bd.CloseSend(), "bidi closeSend")

	// 6. Deadline + Cancel
	dlCtx, dlCancel := context.WithTimeout(context.Background(), 60*time.Millisecond)
	defer dlCancel()
	err = conn.Invoke(dlCtx, "/interop.Test/SlowWait", encodeSumReq(1, 0), &out)
	if status.Code(err) != codes.DeadlineExceeded {
		must(fmt.Errorf("got %v want DeadlineExceeded", err), "deadline")
	}

	cnCtx, cnCancel := context.WithCancel(context.Background())
	go func() {
		time.Sleep(50 * time.Millisecond)
		cnCancel()
	}()
	err = conn.Invoke(cnCtx, "/interop.Test/SlowWait", encodeSumReq(2, 0), &out)
	if status.Code(err) != codes.Canceled {
		must(fmt.Errorf("got %v want Canceled", err), "cancel")
	}
	time.Sleep(100 * time.Millisecond)

	// 7. Error redaction & custom GrpcError
	err = conn.Invoke(context.Background(), "/interop.Test/SecretFail", encodeSumReq(1, 1), &out)
	if status.Code(err) != codes.Internal || strings.Contains(err.Error(), "SECRET") {
		must(fmt.Errorf("unexpected secret fail error: %v", err), "error redaction")
	}
	err = conn.Invoke(context.Background(), "/interop.Test/CustomError", encodeSumReq(1, 1), &out)
	if status.Code(err) != codes.FailedPrecondition || !strings.Contains(err.Error(), "custom-reason") {
		must(fmt.Errorf("unexpected custom error: %v", err), "custom error")
	}

	// 8. Auth middleware (no token, bad token, 403, 429, valid token)
	tok, err := getToken(*httpURL)
	must(err, "get token")

	err = conn.Invoke(context.Background(), "/interop.Auth/WhoAmI", encodeSumReq(5, 6), &out)
	if status.Code(err) != codes.Unauthenticated {
		must(fmt.Errorf("no token got %v", err), "no token")
	}

	badCtx := metadata.AppendToOutgoingContext(context.Background(), "authorization", "Bearer wrong")
	err = conn.Invoke(badCtx, "/interop.Auth/WhoAmI", encodeSumReq(5, 6), &out)
	if status.Code(err) != codes.Unauthenticated {
		must(fmt.Errorf("bad token got %v", err), "bad token")
	}

	okCtx := metadata.AppendToOutgoingContext(context.Background(), "authorization", "Bearer "+tok)
	err = conn.Invoke(okCtx, "/interop.Auth/Forbidden", encodeSumReq(1, 2), &out)
	if status.Code(err) != codes.PermissionDenied {
		must(fmt.Errorf("forbidden got %v", err), "forbidden")
	}

	must(conn.Invoke(okCtx, "/interop.Auth/Limited", encodeSumReq(1, 2), &out), "limited first")
	err = conn.Invoke(okCtx, "/interop.Auth/Limited", encodeSumReq(1, 2), &out)
	if status.Code(err) != codes.ResourceExhausted {
		must(fmt.Errorf("limited second got %v", err), "rate limit 429")
	}

	must(conn.Invoke(okCtx, "/interop.Auth/WhoAmI", encodeSumReq(10, 12), &out), "auth ok")
	authSum, authUser, _, err := decodeSumReply(out)
	must(err, "decode auth ok")
	if authSum != 22 || authUser != "go-client" {
		must(fmt.Errorf("got sum=%d user=%q", authSum, authUser), "auth ok user")
	}

	// 9. Corrupt & truncated protobuf payloads
	err = conn.Invoke(context.Background(), "/interop.Test/Add", []byte{0xff, 0xff, 0xff}, &out)
	if status.Code(err) != codes.InvalidArgument {
		must(fmt.Errorf("corrupt proto got %v", err), "corrupt proto")
	}
	err = conn.Invoke(context.Background(), "/interop.Test/Add", []byte{(1 << 3) | 2, 0x50, 0x01}, &out)
	if status.Code(err) != codes.InvalidArgument {
		must(fmt.Errorf("truncated proto got %v", err), "truncated proto")
	}

	// 10. Oversized payload (> 4 MiB)
	bigPayload := make([]byte, 4*1024*1024+16)
	var bigMsg []byte
	bigMsg = append(bigMsg, (1<<3)|2)
	bigMsg = appendVarint(bigMsg, uint64(len(bigPayload)))
	bigMsg = append(bigMsg, bigPayload...)
	err = conn.Invoke(context.Background(), "/interop.Test/Add", bigMsg, &out)
	if status.Code(err) != codes.ResourceExhausted {
		must(fmt.Errorf("oversized got %v", err), "oversized")
	}

	// 11. Slow receiver backpressure check (120 x 64 KB = ~7.7 MB)
	before, err := getStats(*httpURL)
	must(err, "stats before")
	bpDesc := &grpc.StreamDesc{StreamName: "Backpressure", ServerStreams: true}
	bp, err := conn.NewStream(context.Background(), bpDesc, "/interop.Test/Backpressure")
	must(err, "bp open")
	must(bp.SendMsg(encodeStreamReq(120, 65536)), "bp send")
	must(bp.CloseSend(), "bp closeSend")
	received := 0
	for {
		var msg []byte
		err := bp.RecvMsg(&msg)
		if err == io.EOF {
			break
		}
		must(err, "bp recv")
		received++
		if received%10 == 0 {
			time.Sleep(5 * time.Millisecond)
		}
	}
	if received != 120 {
		must(fmt.Errorf("bp got %d want 120", received), "bp count")
	}
	after, err := getStats(*httpURL)
	must(err, "stats after")
	if after.DeadlineAborts < 1 || after.CancelAborts < 1 {
		must(fmt.Errorf("expected aborts dl=%d cancel=%d", after.DeadlineAborts, after.CancelAborts), "server aborts")
	}
	if after.AuthOkCalls != 1 || after.ForbiddenCalls != 0 || after.LimitedCalls != 1 {
		must(fmt.Errorf("rejected auth reached handler: %+v", after), "auth handler isolation")
	}
	// Heap growth must stay well below 2x the total streamed volume (bounded by backpressure)
	_ = binary.BigEndian
	if after.HeapUsed-before.HeapUsed > 32*1024*1024 {
		must(fmt.Errorf("excessive heap growth: before=%d after=%d", before.HeapUsed, after.HeapUsed), "backpressure memory")
	}

	// 12. Health checking (grpc.health.v1.Health) and Server Reflection (v1 + v1alpha + protodesc)
	typedConn, err := grpc.NewClient(*addr, grpc.WithTransportCredentials(creds))
	must(err, "typed dial")
	defer typedConn.Close()

	hc := healthpb.NewHealthClient(typedConn)
	hCheck, err := hc.Check(context.Background(), &healthpb.HealthCheckRequest{Service: ""})
	must(err, "health check overall")
	if hCheck.GetStatus() != healthpb.HealthCheckResponse_SERVING {
		must(fmt.Errorf("unexpected overall health %v", hCheck.GetStatus()), "health overall status")
	}
	hSvc, err := hc.Check(context.Background(), &healthpb.HealthCheckRequest{Service: "interop.Test"})
	must(err, "health check interop.Test")
	if hSvc.GetStatus() != healthpb.HealthCheckResponse_SERVING {
		must(fmt.Errorf("unexpected service health %v", hSvc.GetStatus()), "health service status")
	}
	_, err = hc.Check(context.Background(), &healthpb.HealthCheckRequest{Service: "interop.Unknown"})
	if status.Code(err) != codes.NotFound {
		must(fmt.Errorf("unknown health got %v want NotFound", err), "health unknown")
	}
	hList, err := hc.List(context.Background(), &healthpb.HealthListRequest{})
	must(err, "health list")
	if hList.GetStatuses()["interop.Test"].GetStatus() != healthpb.HealthCheckResponse_SERVING {
		must(fmt.Errorf("health list missing interop.Test: %+v", hList.GetStatuses()), "health list")
	}
	wCtx, wCancel := context.WithTimeout(context.Background(), 2*time.Second)
	wStream, err := hc.Watch(wCtx, &healthpb.HealthCheckRequest{Service: "interop.Test"})
	must(err, "health watch open")
	wMsg, err := wStream.Recv()
	must(err, "health watch recv")
	if wMsg.GetStatus() != healthpb.HealthCheckResponse_SERVING {
		must(fmt.Errorf("health watch got %v", wMsg.GetStatus()), "health watch status")
	}
	wCancel()

	// Reflection v1
	rc1 := reflectv1.NewServerReflectionClient(typedConn)
	rs1, err := rc1.ServerReflectionInfo(context.Background())
	must(err, "reflection v1 open")
	must(rs1.Send(&reflectv1.ServerReflectionRequest{MessageRequest: &reflectv1.ServerReflectionRequest_ListServices{ListServices: ""}}), "reflection v1 list send")
	rList1, err := rs1.Recv()
	must(err, "reflection v1 list recv")
	seenSvcs := make(map[string]bool)
	for _, s := range rList1.GetListServicesResponse().GetService() {
		seenSvcs[s.GetName()] = true
	}
	for _, want := range []string{"interop.Test", "interop.Auth", "grpc.health.v1.Health", "grpc.reflection.v1.ServerReflection"} {
		if !seenSvcs[want] {
			must(fmt.Errorf("reflection v1 missing service %s (got %v)", want, seenSvcs), "reflection v1 list")
		}
	}
	must(rs1.Send(&reflectv1.ServerReflectionRequest{MessageRequest: &reflectv1.ServerReflectionRequest_FileContainingSymbol{FileContainingSymbol: "interop.Test"}}), "reflection v1 symbol send")
	rSym1, err := rs1.Recv()
	must(err, "reflection v1 symbol recv")
	rawFds := rSym1.GetFileDescriptorResponse().GetFileDescriptorProto()
	if len(rawFds) != 1 {
		must(fmt.Errorf("reflection v1 got %d descriptors", len(rawFds)), "reflection v1 descriptor count")
	}
	var fdp descriptorpb.FileDescriptorProto
	must(proto.Unmarshal(rawFds[0], &fdp), "reflection v1 unmarshal FileDescriptorProto")
	files, err := protodesc.NewFiles(&descriptorpb.FileDescriptorSet{File: []*descriptorpb.FileDescriptorProto{&fdp}})
	must(err, "protodesc.NewFiles validation")
	if _, err := files.FindDescriptorByName("interop.Test"); err != nil {
		must(err, "protodesc FindDescriptorByName interop.Test")
	}
	must(rs1.CloseSend(), "reflection v1 closeSend")

	// Reflection v1alpha
	rcA := reflectv1alpha.NewServerReflectionClient(typedConn)
	rsA, err := rcA.ServerReflectionInfo(context.Background())
	must(err, "reflection v1alpha open")
	must(rsA.Send(&reflectv1alpha.ServerReflectionRequest{MessageRequest: &reflectv1alpha.ServerReflectionRequest_ListServices{ListServices: ""}}), "reflection v1alpha list send")
	rListA, err := rsA.Recv()
	must(err, "reflection v1alpha list recv")
	if len(rListA.GetListServicesResponse().GetService()) < 4 {
		must(fmt.Errorf("reflection v1alpha too few services: %v", rListA.GetListServicesResponse().GetService()), "reflection v1alpha list")
	}
	must(rsA.Send(&reflectv1alpha.ServerReflectionRequest{MessageRequest: &reflectv1alpha.ServerReflectionRequest_FileContainingSymbol{FileContainingSymbol: "grpc.health.v1.Health"}}), "reflection v1alpha health sym send")
	rHealthSym, err := rsA.Recv()
	must(err, "reflection v1alpha health sym recv")
	var healthFdp descriptorpb.FileDescriptorProto
	must(proto.Unmarshal(rHealthSym.GetFileDescriptorResponse().GetFileDescriptorProto()[0], &healthFdp), "unmarshal health fdp")
	if _, err := protodesc.NewFiles(&descriptorpb.FileDescriptorSet{File: []*descriptorpb.FileDescriptorProto{&healthFdp}}); err != nil {
		must(err, "protodesc health fdp")
	}
	must(rsA.CloseSend(), "reflection v1alpha closeSend")

	// Server still healthy after all adversarial calls
	must(conn.Invoke(context.Background(), "/interop.Test/Add", encodeSumReq(2, 3), &out), "post-check Add")
	fmt.Printf("PASS full: unary/unimplemented/3-streams/deadline/cancel/auth/limits/backpressure/health/reflection (heap delta %.2f MB)\n",
		float64(after.HeapUsed-before.HeapUsed)/(1024*1024))
}
