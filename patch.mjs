import fs from 'node:fs';const p='src/runtime/node.ts';let s=fs.readFileSync(p,'utf8').replaceAll('\r\n','\n');const n=s.length;
s=s.replace("    socket.resume();\n    const timer",`    const S: any = socket, Q: any = req;
    const st = () => JSON.stringify([S.bytesRead, S.readableFlowing, S._paused, S._handle?.reading, S.readableLength, S._readableState.reading, Q.readableFlowing, Q.readableLength, Q._dumped]);
    const a = st();
    socket.resume();
    if (process.env.V === 'B') S._handle?.readStart?.();
    setTimeout(() => console.log('  D', a, st(), S.destroyed), 400);
    const timer`);s=s.replace("  const socket = res.socket;\n  const { destroySoon }","  if (process.env.V === 'C') req.resume();\n  const socket = res.socket;\n  const { destroySoon }");if(s.length===n)throw 1;fs.writeFileSync(p,s);
