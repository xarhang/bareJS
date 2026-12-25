import { Context } from "./context";

/** BareJS `RadixNode` class. */
export class RadixNode {
  public children: Record<string, RadixNode> = Object.create(null);
  public staticKeys: string[] = [];
  public paramNode: RadixNode | null = null;
  public paramName: string | null = null;
  public regexParamNodes: Array<{ regex: RegExp; pattern: string; node: RadixNode; methods: Set<string> }> = [];
  public wildcardNode: RadixNode | null = null;
  public handlers: Record<string, Function> = Object.create(null);
  public handlerParams: Record<string, string[]> = Object.create(null);

  public insert(path: string, method: string, handler: Function) {
    let node: RadixNode = this;
    const parts = path.split('/').filter(Boolean);
    const paramNames: string[] = [];
    for (const part of parts) {
      if (part === '*') {
        if (!node.wildcardNode) node.wildcardNode = new RadixNode();
        node = node.wildcardNode;
        break;
      } else if (part.startsWith(':')) {
        const braceIdx = part.indexOf('{');
        if (braceIdx !== -1 && part.endsWith('}')) {
          const pName = part.slice(1, braceIdx);
          const pattern = part.slice(braceIdx + 1, -1);
          // Patterns are tried in the order in which this method first used them. An entry of other methods can only be
          // shared when that keeps the order; otherwise their routes would change which route of this method answers.
          const entries = node.regexParamNodes;
          let entry = entries.find((e) => e.pattern === pattern && e.methods.has(method));
          for (let k = entries.length - 1; !entry && k >= 0 && !entries[k]!.methods.has(method); k--) {
            if (entries[k]!.pattern === pattern) entry = entries[k];
          }
          if (!entry) {
            entry = { regex: new RegExp(`^(?:${pattern})$`), pattern, node: new RadixNode(), methods: new Set() };
            entries.push(entry);
          }
          entry.methods.add(method);
          paramNames.push(pName);
          node = entry.node;
        } else {
          if (!node.paramNode) node.paramNode = new RadixNode();
          const pName = part.slice(1);
          if (!node.paramName) node.paramName = pName;
          paramNames.push(pName);
          node = node.paramNode;
        }
      } else {
        if (!node.children[part]) {
          node.children[part] = new RadixNode();
          node.staticKeys.push(part);
        }
        node = node.children[part]!;
      }
    }
    node.handlers[method] = handler;
    node.handlerParams[method] = paramNames;
  }

  public lookup(method: string, url: string, start: number, ctx: Context) {
    let i = start === -1 ? 0 : start;
    const q = url.indexOf('?', i);
    const len = q === -1 ? url.length : q;
    if (url[i] === '/') i++;

    const safeDecode = (v: string): string => {
      if (v.indexOf('%') === -1) return v;
      try { return decodeURIComponent(v); } catch { return v; }
    };
    const safeDecodeWildcard = (v: string): string => {
      if (v.indexOf('%') === -1) return v;
      try { return decodeURIComponent(v); } catch { return v.split('/').map(safeDecode).join('/'); }
    };

    const applyParams = (names: string[], values: string[], wildcardVal?: string) => {
      const hasProto = names.includes('__proto__');
      const out: Record<string, string> = hasProto ? Object.create(null) : {};
      for (let p = 0; p < names.length; p++) {
        out[names[p]!] = safeDecode(values[p]!);
      }
      if (wildcardVal !== undefined) out['*'] = safeDecodeWildcard(wildcardVal);
      ctx.params = out;
    };

    const matchNode = (node: RadixNode, pos: number, pVals: string[]): Function | null => {
      while (pos < len && url[pos] === '/') pos++;
      if (pos >= len) {
        const h = node.handlers[method];
        if (h) {
          applyParams(node.handlerParams[method] || [], pVals);
          return h;
        }
        if (node.wildcardNode && node.wildcardNode.handlers[method]) {
          applyParams(node.wildcardNode.handlerParams[method] || [], pVals, '');
          return node.wildcardNode.handlers[method]!;
        }
        return null;
      }

      let j = url.indexOf('/', pos);
      if (j === -1 || j > len) j = len;
      const segmentLen = j - pos;

      const keys = node.staticKeys;
      const kLen = keys.length;
      let matchedChild: RadixNode | null = null;

      if (kLen === 1) {
        const key = keys[0]!;
        if (key.length === segmentLen) {
          let match = true;
          for (let m = 0; m < segmentLen; m++) {
            if (key[m] !== url[pos + m]) { match = false; break; }
          }
          if (match) matchedChild = node.children[key]!;
        }
      } else {
        for (let k = 0; k < kLen; k++) {
          const key = keys[k]!;
          if (key.length === segmentLen) {
            let match = true;
            for (let m = 0; m < segmentLen; m++) {
              if (key[m] !== url[pos + m]) { match = false; break; }
            }
            if (match) { matchedChild = node.children[key]!; break; }
          }
        }
      }

      if (matchedChild) {
        const res = matchNode(matchedChild, j + 1, pVals);
        if (res) return res;
      }

      if (node.regexParamNodes.length > 0 && segmentLen > 0) {
        const seg = url.slice(pos, j);
        // Check what the handler will receive, so `%2e` cannot pass a pattern that excludes `.`
        const decoded = safeDecode(seg);
        for (let r = 0; r < node.regexParamNodes.length; r++) {
          const entry = node.regexParamNodes[r]!;
          if (entry.regex.test(decoded)) {
            pVals.push(seg);
            const res = matchNode(entry.node, j + 1, pVals);
            if (res) return res;
            pVals.pop();
          }
        }
      }

      if (node.paramNode && segmentLen > 0) {
        pVals.push(url.slice(pos, j));
        const res = matchNode(node.paramNode, j + 1, pVals);
        if (res) return res;
        pVals.pop();
      }

      if (node.wildcardNode && node.wildcardNode.handlers[method]) {
        applyParams(node.wildcardNode.handlerParams[method] || [], pVals, url.slice(pos, len));
        return node.wildcardNode.handlers[method]!;
      }

      return null;
    };

    ctx.params = {};
    return matchNode(this, i, []);
  }

  private static emitDecode(v: string): string {
    return `(${v}.indexOf('%') === -1 ? ${v} : (() => { try { return decodeURIComponent(${v}); } catch { return ${v}; } })())`;
  }

  private emitParamsAssign(indent: string, names: string[], vars: string[]): string {
    if (names.length === 0) return '';
    const dec = (name: string, v: string) =>
      name === '*'
        ? `(${v}.indexOf('%') === -1 ? ${v} : (() => { try { return decodeURIComponent(${v}); } catch { return ${v}.split('/').map((_s) => { if (_s.indexOf('%') === -1) return _s; try { return decodeURIComponent(_s); } catch { return _s; } }).join('/'); } })())`
        : RadixNode.emitDecode(v);
    if (names.includes('__proto__')) {
      let s = `${indent}{ const _p = Object.create(null);\n`;
      for (let i = 0; i < names.length; i++) {
        s += `${indent}_p[${JSON.stringify(names[i])}] = ${dec(names[i]!, vars[i]!)};\n`;
      }
      return s + `${indent}ctx.params = _p; }\n`;
    }
    const props = names.map((n, i) => `${JSON.stringify(n)}: ${dec(n, vars[i]!)}`).join(', ');
    return `${indent}ctx.params = { ${props} };\n`;
  }

  public jitCompile(
    register: (h: Function) => string,
    level = 0,
    pathPrefix = 'url',
    idxPrefix = 's',
    paramVars: string[] = [],
    emitCall: (hName: string) => string = (h) => `return ${h}(ctx);`
  ): string {
    let code = '';
    const indent = '  '.repeat(level);

    if (Object.keys(this.handlers).length > 0) {
      code += `${indent}if (${idxPrefix} >= urlLen) {\n`;
      code += `${indent}  switch(method) {\n`;
      for (const [m, h] of Object.entries(this.handlers)) {
        const hName = register(h as Function);
        const pNames = this.handlerParams[m] || [];
        const pAssign = pNames.length > 0 ? this.emitParamsAssign('', pNames, paramVars).trim() + ' ' : '';
        code += `${indent}    case ${JSON.stringify(m)}: ${pAssign}${emitCall(hName)}\n`;
      }
      code += `${indent}  }\n`;
      code += `${indent}}\n`;
    }

    const hasChildren = this.staticKeys.length > 0 || this.regexParamNodes.length > 0 || this.paramNode !== null;
    if (hasChildren) {
      const innerIndent = indent + '  ';
      code += `${indent}if (${idxPrefix} < urlLen) {\n`;

      if (this.staticKeys.length > 0) {
        if (this.staticKeys.length === 1) {
          const key = this.staticKeys[0]!;
          const child = this.children[key]!;
          const kLen = key.length;
          const endCheck = `${idxPrefix} + ${kLen} === urlLen || ${pathPrefix}.charCodeAt(${idxPrefix} + ${kLen}) === 47`;
          if (kLen === 1) {
            code += `${innerIndent}if (${pathPrefix}.charCodeAt(${idxPrefix}) === ${key.charCodeAt(0)} && (${endCheck})) {\n`;
          } else {
            code += `${innerIndent}if (${pathPrefix}.startsWith(${JSON.stringify(key)}, ${idxPrefix}) && (${endCheck})) {\n`;
          }
          code += child.jitCompile(register, level + 1, pathPrefix, `${idxPrefix} + ${kLen + 1}`, paramVars, emitCall);
          code += `${innerIndent}}\n`;
        } else {
          code += `${innerIndent}let slash${level} = ${pathPrefix}.indexOf('/', ${idxPrefix});\n`;
          code += `${innerIndent}if (slash${level} === -1 || slash${level} > urlLen) slash${level} = urlLen;\n`;
          code += `${innerIndent}const len${level} = slash${level} - (${idxPrefix});\n`;

          const byLen = new Map<number, string[]>();
          for (const key of this.staticKeys) {
            let list = byLen.get(key.length);
            if (!list) {
              list = [];
              byLen.set(key.length, list);
            }
            list.push(key);
          }

          if (this.staticKeys.length > 8) {
            const byBody = new Map<string, string[]>();
            for (const key of this.staticKeys) {
              const child = this.children[key]!;
              let hIdx = 0;
              const tmpl = child.jitCompile(() => `\x00H${hIdx++}\x00`, level + 1, pathPrefix, `slash${level} + 1`, paramVars, emitCall);
              let list = byBody.get(tmpl);
              if (!list) {
                list = [];
                byBody.set(tmpl, list);
              }
              list.push(key);
            }
            code += `${innerIndent}const seg${level} = ${pathPrefix}.slice(${idxPrefix}, slash${level});\n`;

            const singletons: string[] = [];
            let groupIdx = 0;
            for (const [, groupKeys] of byBody) {
              if (groupKeys.length === 1) {
                singletons.push(groupKeys[0]!);
                continue;
              }
              const fnLists: Function[][] = [];
              for (const key of groupKeys) {
                const child = this.children[key]!;
                const fns: Function[] = [];
                child.jitCompile((h) => { fns.push(h); return ''; }, level + 1, pathPrefix, `slash${level} + 1`, paramVars, emitCall);
                fnLists.push(fns);
              }
              const slotCount = fnLists[0]!.length;
              const gid = `${level}_${groupIdx++}`;
              const slotVars = Array.from({ length: slotCount }, (_, idx) => `_rh${gid}_${idx}`);
              let si = 0;
              const bodyCode = this.children[groupKeys[0]!]!.jitCompile(
                () => slotVars[si++]!,
                level + 1,
                pathPrefix,
                `slash${level} + 1`,
                paramVars,
                emitCall
              );

              if (slotCount === 0) {
                const keySet: Record<string, 1> = Object.create(null);
                for (let gi = 0; gi < groupKeys.length; gi++) keySet[groupKeys[gi]!] = 1;
                const setVar = register(keySet as any);
                code += `${innerIndent}if (${setVar}[seg${level}] === 1) {\n`;
                code += bodyCode;
                code += `${innerIndent}}\n`;
              } else if (slotCount === 1) {
                const dispatchMap: Record<string, Function> = Object.create(null);
                for (let gi = 0; gi < groupKeys.length; gi++) {
                  dispatchMap[groupKeys[gi]!] = fnLists[gi]![0]!;
                }
                const mapVar = register(dispatchMap as any);
                code += `${innerIndent}const ${slotVars[0]} = ${mapVar}[seg${level}];\n`;
                code += `${innerIndent}if (${slotVars[0]} !== undefined) {\n`;
                code += bodyCode;
                code += `${innerIndent}}\n`;
              } else {
                const dispatchMap: Record<string, Function[]> = Object.create(null);
                for (let gi = 0; gi < groupKeys.length; gi++) {
                  dispatchMap[groupKeys[gi]!] = fnLists[gi]!;
                }
                const mapVar = register(dispatchMap as any);
                code += `${innerIndent}const _rm${gid} = ${mapVar}[seg${level}];\n`;
                code += `${innerIndent}if (_rm${gid} !== undefined) {\n`;
                code += `${innerIndent}  const ${slotVars.map((sv, si) => `${sv} = _rm${gid}[${si}]`).join(', ')};\n`;
                code += bodyCode;
                code += `${innerIndent}}\n`;
              }
            }

            if (singletons.length > 0) {
              code += `${innerIndent}switch(seg${level}) {\n`;
              for (const key of singletons) {
                const child = this.children[key]!;
                code += `${innerIndent}  case ${JSON.stringify(key)}: {\n`;
                code += child.jitCompile(register, level + 1, pathPrefix, `slash${level} + 1`, paramVars, emitCall);
                code += `${innerIndent}    break;\n`;
                code += `${innerIndent}  }\n`;
              }
              code += `${innerIndent}}\n`;
            }
          } else {
            code += `${innerIndent}switch(len${level}) {\n`;
            for (const [kLen, keysForLen] of byLen) {
              code += `${innerIndent}  case ${kLen}:\n`;
              for (const key of keysForLen) {
                if (kLen === 1) {
                  code += `${innerIndent}    if (${pathPrefix}.charCodeAt(${idxPrefix}) === ${key.charCodeAt(0)}) {\n`;
                } else {
                  code += `${innerIndent}    if (${pathPrefix}.startsWith(${JSON.stringify(key)}, ${idxPrefix})) {\n`;
                }

                const child = this.children[key]!;
                code += child.jitCompile(register, level + 1, pathPrefix, `slash${level} + 1`, paramVars, emitCall);

                code += `${innerIndent}    }\n`;
              }
              code += `${innerIndent}    break;\n`;
            }
            code += `${innerIndent}}\n`;
          }
        }
      }

      if (this.regexParamNodes.length > 0 || this.paramNode) {
        if (this.staticKeys.length <= 1) {
          code += `${innerIndent}let slash${level} = ${pathPrefix}.indexOf('/', ${idxPrefix});\n`;
          code += `${innerIndent}if (slash${level} === -1 || slash${level} > urlLen) slash${level} = urlLen;\n`;
        }

        const pVar = `pL${level}`;
        code += `${innerIndent}if (slash${level} > ${idxPrefix}) {\n`;
        code += `${innerIndent}  const ${pVar} = ${pathPrefix}.slice(${idxPrefix}, slash${level});\n`;
        const newVars = [...paramVars, pVar];
        if (this.regexParamNodes.length > 0) {
          code += `${innerIndent}  const pD${level} = ${RadixNode.emitDecode(pVar)};\n`;
        }

        for (let r = 0; r < this.regexParamNodes.length; r++) {
          const entry = this.regexParamNodes[r]!;
          const reVar = register(entry.regex as any);
          code += `${innerIndent}  if (${reVar}.test(pD${level})) {\n`;
          code += entry.node.jitCompile(register, level + 2, pathPrefix, `slash${level} + 1`, newVars, emitCall);
          code += `${innerIndent}  }\n`;
        }

        if (this.paramNode) {
          code += this.paramNode.jitCompile(register, level + 1, pathPrefix, `slash${level} + 1`, newVars, emitCall);
        }
        code += `${innerIndent}}\n`;
      }

      code += `${indent}}\n`;
    }

    // 3. Wildcard Node Logic (Catch-All *)
    if (this.wildcardNode && Object.keys(this.wildcardNode.handlers).length > 0) {
      const wVar = `wL${level}`;
      code += `${indent}const ${wVar} = ${pathPrefix}.slice(${idxPrefix}, urlLen);\n`;
      code += `${indent}switch(method) {\n`;
      for (const [m, h] of Object.entries(this.wildcardNode.handlers)) {
        const hName = register(h as Function);
        const pNames = [...(this.wildcardNode.handlerParams[m] || []), '*'];
        const pVars = [...paramVars, wVar];
        const pAssign = this.emitParamsAssign('', pNames, pVars).trim();
        code += `${indent}  case ${JSON.stringify(m)}: ${pAssign} ${emitCall(hName)}\n`;
      }
      code += `${indent}}\n`;
    }

    return code;
  }
}
