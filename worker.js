const CORS = { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Methods': 'GET,OPTIONS', 'Cache-Control': 'no-store' };
const json = (data, status=200) => new Response(JSON.stringify(data), {status, headers:{...CORS,'Content-Type':'application/json; charset=utf-8'}});
const text = (body, status=200) => new Response(body, {status, headers:{...CORS,'Content-Type':'text/plain; charset=utf-8'}});
const APP = 'PTSubsTranslator v1.1.0';

function findZipSrt(buf) {
  const v = new DataView(buf);
  let eocd = -1;
  for (let i = buf.byteLength - 22; i >= Math.max(0, buf.byteLength - 65558); i--) if (v.getUint32(i, true) === 0x06054b50) { eocd=i; break; }
  if (eocd < 0) throw new Error('ZIP inválido.');
  const count = v.getUint16(eocd + 10, true);
  let p = v.getUint32(eocd + 16, true);
  let chosen = null;
  for (let i=0; i<count; i++) {
    if (v.getUint32(p, true) !== 0x02014b50) break;
    const method=v.getUint16(p+10,true), csize=v.getUint32(p+20,true), nlen=v.getUint16(p+28,true), elen=v.getUint16(p+30,true), clen=v.getUint16(p+32,true), offset=v.getUint32(p+42,true);
    const name=new TextDecoder().decode(new Uint8Array(buf,p+46,nlen));
    if (/\.(srt|vtt)$/i.test(name) && !name.startsWith('__MACOSX/')) { chosen={method,csize,offset,name}; if (/\.srt$/i.test(name)) break; }
    p += 46+nlen+elen+clen;
  }
  if (!chosen) throw new Error('O ZIP não contém SRT/VTT.');
  const q=chosen.offset;
  if (v.getUint32(q,true)!==0x04034b50) throw new Error('ZIP local inválido.');
  const start=q+30+v.getUint16(q+26,true)+v.getUint16(q+28,true);
  const bytes=new Uint8Array(buf,start,chosen.csize);
  if (chosen.method===0) return new TextDecoder('utf-8').decode(bytes).replace(/^\uFEFF/,'');
  if (chosen.method!==8) throw new Error('Método ZIP não suportado.');
  return new Response(new Blob([bytes]).stream().pipeThrough(new DecompressionStream('deflate-raw'))).text().then(s=>s.replace(/^\uFEFF/,''));
}
async function decodeSubtitle(response) {
  const ab=await response.arrayBuffer();
  const b=new Uint8Array(ab);
  if (b[0]===0x50 && b[1]===0x4b) return await findZipSrt(ab);
  let s=new TextDecoder('utf-8').decode(b);
  if (s.includes('\uFFFD')) s=new TextDecoder('windows-1252').decode(b);
  return s.replace(/^\uFEFF/,'');
}
function parseSrt(src) {
  const blocks=src.replace(/\r/g,'').trim().split(/\n{2,}/), cues=[];
  for (const block of blocks) { const lines=block.split('\n'); const ti=lines.findIndex(x=>/\d{2}:\d{2}:\d{2}[,.]\d{3}\s*-->\s*\d{2}:\d{2}:\d{2}[,.]\d{3}/.test(x)); if(ti>=0)cues.push({before:lines.slice(0,ti+1),text:lines.slice(ti+1)}); }
  if(!cues.length) throw new Error('A legenda não parece estar em formato SRT.'); return cues;
}
async function translateChunk(lines, env) {
  if (!env.AI) throw new Error('Workers AI não está ligado ao Worker. Confirma a secção [ai] no wrangler.toml.');
  const schema = {
    name: 'subtitle_translations',
    strict: true,
    schema: {
      type: 'object',
      properties: { translations: { type: 'array', items: { type: 'string' } } },
      required: ['translations'],
      additionalProperties: false
    }
  };
  const result = await env.AI.run('@cf/google/gemma-4-26b-a4b-it', {
    messages: [
      { role: 'system', content: 'Traduz cada elemento do array de inglês para português europeu (Portugal). Devolve exatamente um texto traduzido por elemento, pela mesma ordem. Não juntes, dividas, omitas nem acrescentes elementos. Responde apenas com o objeto JSON pedido.' },
      { role: 'user', content: JSON.stringify({ translations_to_translate: lines }) }
    ],
    response_format: { type: 'json_schema', json_schema: schema },
    chat_template_kwargs: { enable_thinking: false },
    temperature: 0.1,
    max_tokens: 4096
  });

  let data = result?.response ?? result?.choices?.[0]?.message?.content ?? result?.result?.response;
  if (typeof data === 'string') {
    const cleaned = data.trim().replace(/^\x60{3}(?:json)?\s*/i, '').replace(/\s*\x60{3}$/i, '');
    try { data = JSON.parse(cleaned); }
    catch {
      const match = cleaned.match(/\{[\s\S]*\}/);
      if (match) { try { data = JSON.parse(match[0]); } catch { data = null; } }
      else data = null;
    }
  }
  if (data && !Array.isArray(data.translations) && data.response && Array.isArray(data.response.translations)) data = data.response;
  if (!data || !Array.isArray(data.translations) || data.translations.some(x => typeof x !== 'string' || !x.trim())) {
    const shape = result?.choices?.[0]?.message?.content ? 'choices.message.content' : (result?.response !== undefined ? 'response' : Object.keys(result || {}).join(','));
    throw new Error('Resposta do modelo sem a lista JSON esperada (formato: ' + (shape || 'desconhecido') + ').');
  }
  return data.translations;
}
async function translateSrt(srt, env) {
  if (srt.length > 130000) throw new Error('Legenda demasiado grande para o plano gratuito.');
  const cues = parseSrt(srt);
  const pending = [];
  for (let i = 0; i < cues.length; i++) {
    const original = cues[i].text.join(' ').replace(/\s+/g, ' ').trim();
    if (original) pending.push({ i, original });
  }

  // Cada fala ocupa um parágrafo. O modelo não recebe marcadores artificiais;
  // os parágrafos são validados antes de associar traduções aos timecodes.
  const maxCues = 40;
  const maxChars = 2600;
  let batch = [];
  let batchChars = 0;

  async function flush() {
    if (!batch.length) return;
    const parts = await translateChunk(batch.map(x => x.original), env);
    if (parts.length !== batch.length) {
      throw new Error('O modelo devolveu um número diferente de traduções. A legenda original foi preservada.');
    }
    for (let j = 0; j < batch.length; j++) cues[batch[j].i].text = [parts[j].replace(/\s+/g, ' ').trim()];
    batch = [];
    batchChars = 0;
  }

  for (const item of pending) {
    if (batch.length && (batch.length >= maxCues || batchChars + item.original.length > maxChars)) {
      await flush();
    }
    batch.push(item);
    batchChars += item.original.length;
  }
  await flush();

  return cues.map(c => [...c.before, ...c.text].join('\n')).join('\n\n') + '\n';
}
function srtToVtt(srt) {
  const body = srt.replace(/^\uFEFF/, '').replace(/\r/g, '').replace(/(\d{2}:\d{2}:\d{2}),(\d{3})/g, '$1.$2').trim();
  return 'WEBVTT\n\n' + body + '\n';
}
async function fetchOpenSubtitle(fileId, env) {
  const r=await fetch('https://api.opensubtitles.com/api/v1/download',{method:'POST',headers:{'Api-Key':env.OPENSUBTITLES_API_KEY,'User-Agent':APP,'Content-Type':'application/json','Accept':'application/json'},body:JSON.stringify({file_id:Number(fileId),sub_format:'srt'})});
  const d=await r.json().catch(()=>({}));
  if(!r.ok||!d.link) {
    const detail = [d.message, d.remaining !== undefined ? `downloads restantes: ${d.remaining}` : null, d.reset_time ? `renova em: ${d.reset_time}` : null].filter(Boolean).join(' — ');
    throw new Error(`OpenSubtitles download HTTP ${r.status}${detail ? ': ' + detail : ''}`);
  }
  const f=await fetch(d.link);
  if(!f.ok)throw new Error(`Falha ao obter ficheiro OpenSubtitles (HTTP ${f.status}).`);
  return f;
}
async function fetchSubdl(nid,fid,env){const r=await fetch(`https://dl.subdl.com/subtitle/${encodeURIComponent(nid)}/${encodeURIComponent(fid)}`,{headers:{'x-api-key':env.SUBDL_API_KEY}});if(!r.ok)throw new Error(`SubDL HTTP ${r.status}`);return r;}
async function fetchWyzieUrl(raw){
  let u;try{u=new URL(raw);}catch{throw new Error('URL Wyzie inválido.');}
  if(u.protocol!=='https:'||u.hostname!=='sub.wyzie.io'||!u.pathname.startsWith('/c/'))throw new Error('URL de transferência Wyzie não autorizada.');
  u.searchParams.set('to','srt');
  const r=await fetch(u.toString(),{headers:{'Accept':'text/plain,application/x-subrip'}});
  if(!r.ok)throw new Error(`Wyzie download HTTP ${r.status}`);
  return r;
}
async function searchWyzie(imdb,type,season,episode,origin,env){
  const p=new URLSearchParams({id:imdb,language:'en',format:'srt',source:'all',key:env.WYZIE_API_KEY});
  if(type==='series'&&season&&episode){p.set('season',season);p.set('episode',episode);}
  const r=await fetch(`https://sub.wyzie.io/search?${p}`,{headers:{'Accept':'application/json'}});
  const b=await r.json().catch(()=>[]);
  if(!r.ok)return {count:0,error:`Wyzie HTTP ${r.status}: ${b.message||b.details||'falha na pesquisa'}`,items:[]};
  const items=[];
  for(const x of (Array.isArray(b)?b:[])){
    if(!x.url||String(x.language||'').split('-')[0].toLowerCase()!=='en')continue;
    let u;try{u=new URL(x.url);}catch{continue;}
    if(u.hostname!=='sub.wyzie.io'||!u.pathname.startsWith('/c/'))continue;
    const encoded=encodeURIComponent(x.url),id=String(x.id||items.length),label=x.release||x.fileName||x.media||'Wyzie';
    items.push({id:`wyzie-${id}`,lang:'eng',label:`English — Wyzie (${x.source||'várias fontes'}) — ${label}`,url:`${origin}/file/wyzie/${encoded}`},
      {id:`pt-pt-wyzie-${id}`,lang:'por',label:`Português (Portugal) — tradução automática — Wyzie — ${label}`,url:`${origin}/translate/wyzie/${encoded}.vtt`});
  }
  return {count:items.length,items};
}
async function sha256(s){const d=await crypto.subtle.digest('SHA-256',new TextEncoder().encode(s));return [...new Uint8Array(d)].map(x=>x.toString(16).padStart(2,'0')).join('');}
async function searchOS(imdb,type,season,episode,origin,env){const p=new URLSearchParams({imdb_id:imdb,languages:'en'});if(type==='series'&&season&&episode){p.set('season_number',season);p.set('episode_number',episode);}const r=await fetch(`https://api.opensubtitles.com/api/v1/subtitles?${p}`,{headers:{'Api-Key':env.OPENSUBTITLES_API_KEY,'User-Agent':APP,'Accept':'application/json'}});const b=await r.json().catch(()=>({}));if(!r.ok)return {count:0,error:`OpenSubtitles HTTP ${r.status}`,items:[]};const items=[];for(const x of (b.data||[])){const a=x.attributes||{};if(String(a.language).toLowerCase()!=='en')continue;for(const f of(a.files||[])){if(!f.file_id)continue;const label=a.release||a.feature_details?.title||'OpenSubtitles';items.push({id:`opensubs-${f.file_id}`,lang:'eng',label:`English — OpenSubtitles — ${label}`,url:`${origin}/file/os/${f.file_id}`},{id:`pt-pt-os-${f.file_id}`,lang:'por',label:`Português (Portugal) — tradução automática — OpenSubtitles — ${label}`,url:`${origin}/translate/os/${f.file_id}.vtt`});}}return {count:items.length,items};}
async function searchSubDL(imdb,type,season,episode,origin,env){const p=new URLSearchParams({imdb_id:imdb,type:type==='movie'?'movie':'tv',languages:'en',unpack:'1'});if(type==='series'&&season&&episode){p.set('season',season);p.set('episode',episode);}const r=await fetch(`https://api.subdl.com/api/v2/subtitles/search?${p}`,{headers:{Authorization:`Bearer ${env.SUBDL_API_KEY}`}});const b=await r.json().catch(()=>({}));if(!r.ok)return {count:0,error:`SubDL HTTP ${r.status}`,items:[]};const items=[];for(const rec of(b.subtitles||[])){for(const f of(rec.unpack_files||[])){if(!['en','eng','english'].includes(String(f.language||'').toLowerCase()))continue;let u;try{u=new URL(f.url||'','https://dl.subdl.com');}catch{continue;}if(u.hostname!=='dl.subdl.com'||u.protocol!=='https:')continue;const z=u.pathname.split('/').filter(Boolean);if(z.length<3||z[0]!=='subtitle')continue;const n=rec.n_id||z[1], fid=z[2], label=f.release_name||f.name||rec.release_name||'Legenda';items.push({id:`subdl-${n}-${fid}`,lang:'eng',label:`English — SubDL — ${label}`,url:`${origin}/file/subdl/${n}/${fid}`},{id:`pt-pt-subdl-${n}-${fid}`,lang:'por',label:`Português (Portugal) — tradução automática — SubDL — ${label}`,url:`${origin}/translate/subdl/${n}/${fid}.vtt`});}}return {count:items.length,items};}
export default { async fetch(request,env,ctx){if(request.method==='OPTIONS')return new Response(null,{headers:CORS});const u=new URL(request.url),path=u.pathname;
  if(path==='/manifest.json')return json({id:'pt.pneves.pt-subs-translator',version:'1.1.0',name:'PT Subs Translator',description:'Pesquisa e traduz legendas para português de Portugal através de Wyzie, SubDL e OpenSubtitles.',resources:[{name:'subtitles',types:['movie','series'],idPrefixes:['tt']}],types:['movie','series'],catalogs:[],idPrefixes:['tt'],behaviorHints:{configurable:false,configurationRequired:false}});
  const m=path.match(/^\/subtitles\/(movie|series)\/(.+)\.json$/);if(m){const type=m[1],parts=decodeURIComponent(m[2]).split(':'),imdb=parts[0],season=parts[1]||null,episode=parts[2]||null;if(!/^tt\d+$/.test(imdb))return json({subtitles:[],error:'ID IMDb inválido.'});const results=[],diagnostic={};if(env.WYZIE_API_KEY){try{const x=await searchWyzie(imdb,type,season,episode,u.origin,env);results.push(...x.items);diagnostic.wyzie={count:x.count,error:x.error||null};}catch(e){diagnostic.wyzie={count:0,error:e.message};}}else diagnostic.wyzie={count:0,error:'WYZIE_API_KEY não configurada.'};if(env.OPENSUBTITLES_API_KEY){try{const x=await searchOS(imdb,type,season,episode,u.origin,env);results.push(...x.items);diagnostic.opensubtitles={count:x.count,error:x.error||null};}catch{diagnostic.opensubtitles={count:0,error:'Falha de ligação ao OpenSubtitles.'};}}else diagnostic.opensubtitles={count:0,error:'OPENSUBTITLES_API_KEY não configurada.'};if(env.SUBDL_API_KEY){try{const x=await searchSubDL(imdb,type,season,episode,u.origin,env);results.push(...x.items);diagnostic.subdl={count:x.count,error:x.error||null};}catch{diagnostic.subdl={count:0,error:'Falha de ligação ao SubDL.'};}}else diagnostic.subdl={count:0,error:'SUBDL_API_KEY não configurada.'};return json({subtitles:results.slice(0,40),diagnostic:{...diagnostic,translation:'pt-PT automática; cache Cloudflare Cache API; serviço público sujeito a disponibilidade'}});}
  const wm=path.match(/^\/file\/wyzie\/(.+)$/);if(wm){try{return new Response(await (await fetchWyzieUrl(decodeURIComponent(wm[1]))).arrayBuffer(),{headers:{...CORS,'Content-Type':'text/plain; charset=utf-8'}});}catch(e){return text(e.message,502);}}
  const fm=path.match(/^\/file\/os\/(\d+)$/);if(fm){try{return new Response(await (await fetchOpenSubtitle(fm[1],env)).arrayBuffer(),{headers:{...CORS,'Content-Type':'text/plain; charset=utf-8'}});}catch(e){return text(e.message,502);}}
  const sm=path.match(/^\/file\/subdl\/([A-Za-z0-9_-]+)\/([A-Za-z0-9_-]+)$/);if(sm){try{const r=await fetchSubdl(sm[1],sm[2],env);return new Response(await r.arrayBuffer(),{headers:{...CORS,'Content-Type':r.headers.get('content-type')||'application/octet-stream'}});}catch(e){return text(e.message,502);}}
  const tm=path.match(/^\/translate\/(os)\/(\d+)(?:\.(srt|vtt))?$/);const ts=path.match(/^\/translate\/subdl\/([A-Za-z0-9_-]+)\/([A-Za-z0-9_-]+)(?:\.(srt|vtt))?$/);const tw=path.match(/^\/translate\/wyzie\/(.+)\.(srt|vtt)$/);if(tm||ts||tw){const isVtt=(tm?tm[3]:ts?ts[3]:tw[2])==='vtt';const wyzieRaw=tw?decodeURIComponent(tw[1]):null;const key=(tm?`os-${tm[2]}`:ts?`subdl-${ts[1]}-${ts[2]}`:`wyzie-${await sha256(wyzieRaw)}`)+(isVtt?'-vtt':'-srt');const cacheUrl=new URL(`/__cache/${key}`,u.origin);const cache= caches.default;const hit=await cache.match(cacheUrl);if(hit)return hit;try{const source=tm?await fetchOpenSubtitle(tm[2],env):ts?await fetchSubdl(ts[1],ts[2],env):await fetchWyzieUrl(wyzieRaw);const srt=await decodeSubtitle(source);const translated=await translateSrt(srt,env);const output=isVtt?srtToVtt(translated):translated;const mime=isVtt?'text/vtt; charset=utf-8':'application/x-subrip; charset=utf-8';const response=new Response(output,{headers:{...CORS,'Content-Type':mime}});const cacheCopy=new Response(output,{headers:{...CORS,'Content-Type':mime,'Cache-Control':'public, max-age=86400'}});ctx.waitUntil(cache.put(cacheUrl,cacheCopy));return response;}catch(e){return text(`Falha na tradução: ${e.message}`,502);}}
  if(path==='/')return text('PT Subs Translator 1.0.5 — Worker ativo.');return text('Rota não encontrada.',404);
}};