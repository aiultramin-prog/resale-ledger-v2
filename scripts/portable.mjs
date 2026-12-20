import { build } from 'vite';
import react from '@vitejs/plugin-react';
import {readFileSync,writeFileSync} from 'node:fs';
const result = await build({
  configFile:false, publicDir:false,
  plugins:[react(),{name:'no-worker',resolveId(id){if(id==='virtual:pwa-register')return '\0offline';},load(id){if(id==='\0offline')return 'export const registerSW=()=>()=>{};'}}],
  define:{'import.meta.env.DEV':'false','import.meta.url':'document.baseURI'},
  build:{target:'es2022',write:false,cssCodeSplit:false,assetsInlineLimit:4*1024*1024,chunkSizeWarningLimit:4000,
    rolldownOptions:{input:'src/main.tsx',output:{format:'iife',codeSplitting:false}}}
});
const output=result.output??result[0].output;
const js=output.filter(o=>o.type==='chunk'),css=output.filter(o=>o.fileName.endsWith('.css'));
if(js.length!==1||css.length!==1)throw Error('Standalone build unexpectedly has more chunks');
const content=`<!DOCTYPE html><html lang="ko"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; connect-src 'none'; base-uri 'none'; form-action 'none'">
<title>남김 · 오프라인 장부</title><style>${css[0].source}</style></head><body><div id="root"></div>
<script>window.__NAMGIM_OFFLINE__=true;
${js[0].code.replace(/<\/script/gi,'<\\/script')}</script></body></html>`;
writeFileSync('dist/namgim-offline.html',content);
writeFileSync('dist/.nojekyll','');
if(!readFileSync('dist/index.html','utf8').includes('남김'))throw Error('Invalid index');
