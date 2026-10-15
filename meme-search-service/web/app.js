'use strict';
const $ = id => document.getElementById(id);
const names = {imgflip:'Imgflip · 免费热门模板',x:'X',reddit:'Reddit',discord:'Discord',wechat:'微信 · 本地库'};
for(const [source,label] of Object.entries(names)){const l=document.createElement('label');const c=document.createElement('input');c.type='checkbox';c.value=source;c.checked=true;l.append(c,document.createTextNode(label));$('sources').append(l)}
let cursor=null, request=null, sequence=0, controller=null;
const blobURLs=[];
function headers(){const key=$('key').value;return {'Content-Type':'application/json',...(key?{Authorization:'Bearer '+key}:{})}}
function link(text,url){const a=document.createElement('a');a.textContent=text;a.href=url;a.target='_blank';a.rel='noopener noreferrer';return a}
async function showCard(item,seq){
 const card=document.createElement('article');card.className='card';const img=document.createElement('img');img.alt=item.title;img.loading='lazy';img.referrerPolicy='no-referrer';
 if(item.image_url.startsWith('/assets/')){try{const r=await fetch(item.image_url,{headers:headers()});if(r.ok){const url=URL.createObjectURL(await r.blob());blobURLs.push(url);img.src=url}}catch{img.alt='本地素材读取失败'}}else if(item.image_url.startsWith('https://'))img.src=item.image_url;
 if(seq!==sequence)return;
 const body=document.createElement('section');const badge=document.createElement('span');badge.className='badge';badge.textContent=`${item.source.toUpperCase()} / ${item.origin_kind==='fixture'?'离线演示样例':item.origin_kind==='local_import'?'本地导入':'在线结果'}`;
 const title=document.createElement('h3');title.textContent=item.title;
 const meta=document.createElement('p');meta.className='meta';meta.textContent=`相关度 ${item.score} · 授权 ${item.license} · 内容标记 ${item.safety}`;
 const copy=document.createElement('button');copy.textContent='复制素材 JSON';copy.onclick=async()=>{try{await navigator.clipboard.writeText(JSON.stringify(item,null,2));copy.textContent='已复制'}catch{copy.textContent='浏览器未允许复制'}};
 body.append(badge,title,meta);if(item.source_url)body.append(link('查看原始来源',item.source_url));body.append(document.createElement('br'),copy);card.append(img,body);$('results').append(card)
}
async function search(more=false){
 if(!more){controller?.abort();sequence++;cursor=null;request={query:$('query').value,sources:[...$('sources').querySelectorAll('input:checked')].map(x=>x.value),limit:12,safe:true};$('results').replaceChildren();$('health').replaceChildren();$('links').replaceChildren();blobURLs.splice(0).forEach(URL.revokeObjectURL)}
 const seq=sequence;controller=new AbortController();$('submit').disabled=true;$('more').disabled=true;$('status').textContent='搜索中…';
 try{const r=await fetch('/v1/search',{method:'POST',headers:headers(),body:JSON.stringify({...request,...(more?{cursor}:{})}),signal:controller.signal});const data=await r.json();if(seq!==sequence)return;if(!r.ok)throw new Error(data.error?.message||'搜索失败');
 cursor=data.next_cursor;for(const item of data.results)await showCard(item,seq);if(seq!==sequence)return;
 $('status').textContent=`${data.mode==='demo'?'离线演示 · ':''}本页 ${data.results.length} 张 · 识别意图：${data.query.intents.join(' / ')||'关键词匹配'}${data.partial?' · 部分来源不可用':''}`;
 $('health').replaceChildren();for(const [source,state] of Object.entries(data.sources)){const box=document.createElement('div');box.className='health';const title=document.createElement('strong');title.textContent=`${source}: ${state.status}`;box.append(title,document.createTextNode(state.detail));$('health').append(box)}
 $('links').replaceChildren();for(const entry of data.manual_search_links)$('links').append(link(`${entry.source} 手动搜索链接（非图片结果）`,entry.url));$('more').hidden=!cursor;
 }catch(error){if(error.name!=='AbortError'&&seq===sequence){$('status').textContent=error.message;$('more').hidden=true}}
 finally{if(seq===sequence){$('submit').disabled=false;$('more').disabled=false}}
}
$('form').onsubmit=e=>{e.preventDefault();search()};$('more').onclick=()=>search(true);document.querySelectorAll('[data-query]').forEach(button=>button.onclick=()=>{$('query').value=button.dataset.query;search()});
