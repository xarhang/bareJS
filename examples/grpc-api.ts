import { BareJS, bareAuth, securityHeaders } from '../src/index';
import {
  GrpcError,
  GrpcHealthStatus,
  GrpcStatus,
  createGrpcHealth,
  defineService,
  grpc,
  proto
} from '../src/grpc/index';

const SECRET =
  process.env.JWT_SECRET ??
  (process.env.NODE_ENV === 'production' ? '' : `${crypto.randomUUID()}${crypto.randomUUID()}`);
if (!SECRET || SECRET.length < 32) {
  throw new Error('JWT_SECRET (>= 32 random characters) must be configured');
}

const GetOrderRequest = proto.message({ id: proto.int32(1) }, 'GetOrderRequest');
const Order = proto.message(
  {
    id: proto.int32(1),
    item: proto.string(2),
    quantity: proto.int32(3)
  },
  'Order'
);

const ORDERS = new Map<number, { id: number; item: string; quantity: number }>([
  [1, { id: 1, item: 'matcha', quantity: 2 }],
  [2, { id: 2, item: 'oolong', quantity: 1 }]
]);

const orders = defineService('shop.Orders', {
  GetOrder: {
    request: GetOrderRequest,
    response: Order,
    handler(req) {
      const found = ORDERS.get(req.id);
      if (!found) {
        throw new GrpcError(GrpcStatus.NOT_FOUND, `Order ${req.id} not found`);
      }
      return found;
    }
  },
  WatchOrders: {
    kind: 'server-stream',
    request: GetOrderRequest,
    response: Order,
    async *handler() {
      for (const order of ORDERS.values()) {
        yield order;
      }
    }
  }
});

const health = createGrpcHealth({
  services: {
    'shop.Orders': GrpcHealthStatus.SERVING
  }
});

const parsedGrpcPort = process.env.GRPC_PORT ? Number(process.env.GRPC_PORT) : 50051;
const grpcPlugin = grpc({
  port: Number.isInteger(parsedGrpcPort) && parsedGrpcPort >= 0 && parsedGrpcPort <= 65535 ? parsedGrpcPort : 50051,
  services: [orders],
  health,
  reflection: true
});

const auth = bareAuth({ secret: SECRET });

export const app = new BareJS()
  .useLog({ format: 'json' })
  .use(securityHeaders())
  .get('/health', () => ({ ok: true, grpc: health.getStatus('shop.Orders') }))
  .get('/proto', (ctx) => ctx.text(grpcPlugin.toProto()))
  // The health probes of Kubernetes and Cloud Run send no token
  .use((ctx, next) => (new URL(ctx.req.url).pathname.startsWith('/grpc.health.v1.Health/') ? next() : auth(ctx, next)))
  .use(grpcPlugin);

if (import.meta.main) {
  await app.listen(Number(process.env.PORT || 3000));
  console.log(`gRPC listening on :${grpcPlugin.port}`);
}
