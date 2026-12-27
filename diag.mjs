import net from 'node:net';import { pathToFileURL } from 'node:url';const { BareJS } = await import(pathToFileURL(process.cwd()+'/dist/index.js').href);
const app=new BareJS();app.post('/t',async c=>c.text(String((await c.req.text()).length)));
const s=await app.listen(0,'127.0.0.1',undefined,{engine:'http',maxRequestBodySize:4096});await s.ready;
const one=(first,piece,total,chunked)=>new Promise(r=>{let g='',er='',tEnd=-1,sent=0;const t=Date.now();const c=net.connect({port:s.port,host:'127.0.0.1',allowHalfOpen:true});c.on('error',e=>er=e.code);c.on('data',d=>g+=d);let fin=0;c.on('end',()=>fin=Date.now()-t);c.on('close',()=>r(`R ${process.env.V} first=${first} piece=${piece} chunked=${!!chunked} 413=${/ 413 /.test(g)} err=${er} ms=${Date.now()-t} fin=${fin} clientEnded=${tEnd} sent=${sent}`));
 const P=chunked?Buffer.from('1\r\nx\r\n'.repeat(piece/6|0)):Buffer.alloc(piece,120);
 c.write(Buffer.concat([Buffer.from('POST /t HTTP/1.1\r\nHost: x\r\n'+(chunked?'Transfer-Encoding: chunked':'Content-Length: '+total)+'\r\n\r\n'),Buffer.alloc(chunked?0:first,120)]));
 (async()=>{for(let n=first;n<total&&!c.destroyed;n+=piece){await new Promise(q=>c.write(P,()=>q()));sent=n+piece}if(!c.destroyed){c.end();tEnd=Date.now()-t}})()});
for(let i=0;i<4;i++)for(const [f,p,ch] of [[0,50000],[0,5000],[60000,50000],[200000,400000],[0,50000,true]])console.log(await one(f,p,2000000,ch));
process.exit();
