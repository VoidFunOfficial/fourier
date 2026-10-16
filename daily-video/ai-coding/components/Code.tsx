import {Appear,C,H,M,Word,motion,ease,abs} from './Stage';
import {MacBrowserToolbar} from './MacWindowChrome';
import type {ReactNode,CSSProperties} from '@fourier-video/sdk';
export function Syntax({text}:{text:string}){
 return <>{text.split(/("[^"\n]*"|'[^'\n]*'|\b(?:if|else|for|in|def|print|printf|console|log|return)\b|\b\d+\b)/g).map((s,i)=><span key={i} style={{color:/^["']/.test(s)?'var(--string)':/^(if|else|for|in|def|return)$/.test(s)?'var(--accent)':/^\d/.test(s)?'var(--accent)':undefined}}>{s}</span>)}</>;
}
export type CodeMark={line?:number;text?:string;from?:number;to?:number;at:number;end?:number;kind?:'fill'|'underline'|'outline'};
// Highlights are children of the measured text span. No estimated glyph widths or global x/y.
function Mark({mark,leftEdge=true,rightEdge=true}:{mark:CodeMark;leftEdge?:boolean;rightEdge?:boolean}){
 const duration=mark.end===undefined?.42:Math.max(.48,mark.end-mark.at);
 const edge='3px solid var(--accent)';
 return <motion.span aria-hidden animate={mark.end===undefined?[{scaleX:0,opacity:0,offset:0},{scaleX:1,opacity:1,offset:1}]:[{scaleX:0,opacity:0,offset:0},{scaleX:1,opacity:1,offset:Math.min(.3,.3/duration)},{scaleX:1,opacity:1,offset:.93},{scaleX:1,opacity:0,offset:1}]} transition={{delay:mark.at,duration,ease:'linear',fill:'both'}} style={{...abs,top:mark.kind==='underline'?'auto':'.08em',bottom:'.08em',left:leftEdge?'-.035em':0,right:rightEdge?'-.035em':0,height:mark.kind==='underline'?5:undefined,background:mark.kind==='outline'?'transparent':'var(--accent)',opacity:.2,borderTop:mark.kind==='outline'?edge:undefined,borderBottom:mark.kind==='outline'?edge:undefined,borderLeft:mark.kind==='outline'&&leftEdge?edge:undefined,borderRight:mark.kind==='outline'&&rightEdge?edge:undefined,borderRadius:`${leftEdge?7:0}px ${rightEdge?7:0}px ${rightEdge?7:0}px ${leftEdge?7:0}px`,transformOrigin:'left',pointerEvents:'none',mixBlendMode:mark.kind==='fill'?'multiply':undefined}}/>;
}
export function Code({text,x=180,y=160,w=1500,size=58,at=0,highlight=-1,marks=[]}:{text:string;x?:number;y?:number;w?:number;size?:number;at?:number;highlight?:number;marks?:CodeMark[]}){
 return <Appear x={x} y={y} w={w} at={at}><div data-code style={{display:'inline-block',maxWidth:'100%',padding:'10px 24px 16px',borderRadius:18,background:'var(--code-surface,#ffffff55)',boxShadow:'0 8px 32px #30291808',fontFamily:`${M},${H}`,fontSize:size,lineHeight:1.6,whiteSpace:'pre',letterSpacing:'-.035em',color:'var(--ink)'}}>{text.split('\n').map((line,i)=>{
 const rowMarks=marks.filter(m=>(m.line??0)===i).concat(i===highlight?[{at,kind:'fill' as const}]:[]);
 const ranges=rowMarks.map(m=>{const start=m.text!==undefined?line.indexOf(m.text):m.from??0;return {...m,start,stop:m.text!==undefined?start+m.text.length:m.to??line.length};}).filter(m=>m.start>=0&&m.stop>m.start);
 const cuts=[...new Set([0,line.length,...ranges.flatMap(m=>[m.start,m.stop])])].sort((a,b)=>a-b);
 return <motion.div key={i} initial={{opacity:0,x:-12,clipPath:'inset(0 100% 0 0)'}} animate={{opacity:1,x:0,clipPath:'inset(0 -2% 0 -2%)'}} transition={{delay:at+i*.13,duration:.42,ease,fill:'both'}} style={{position:'relative',minHeight:'1.6em'}}>{cuts.slice(0,-1).map((a,j)=>{const b=cuts[j+1]!;return <span key={a} style={{position:'relative',display:'inline-block'}}>{ranges.filter(m=>m.start<=a&&m.stop>=b).map((m,k)=><span key={k} style={{opacity:m.kind==='outline'||m.kind==='underline'?1:.18}}><Mark mark={m} leftEdge={m.start===a} rightEdge={m.stop===b}/></span>)}<span style={{position:'relative'}}><Syntax text={line.slice(a,b)}/></span></span>;})}</motion.div>;
 })}</div></Appear>;
}
export function Terminal({children,x=1070,y=340,w=650,h=350,at=0}:{children:ReactNode;x?:number;y?:number;w?:number;h?:number;at?:number}){
 return <Appear x={x} y={y} w={w} at={at} scale><div style={{height:h,borderRadius:18,overflow:'hidden',background:C.ink,color:C.paper,boxShadow:'0 24px 60px #25252220'}}><MacBrowserToolbar url="终端" height={60} accent={C.red}/><div style={{padding:35,fontSize:40,lineHeight:1.65}}>{children}</div></div></Appear>;
}
export function Browser({children,x=240,y=130,w=1440,h=680,at=0,url='localhost'}:{children:ReactNode;x?:number;y?:number;w?:number;h?:number;at?:number;url?:string}){return <Appear x={x} y={y} w={w} at={at} scale><div style={{height:h,borderRadius:24,overflow:'hidden',background:'#fffdf8',color:C.ink,...({'--ink':C.ink,'--accent':C.red,'--string':C.olive,'--code-surface':'#f1eee3'} as CSSProperties),border:'1px solid #c8c1b5',boxShadow:'0 24px 70px #25252220'}}><MacBrowserToolbar url={url} height={74} accent={C.red}/><div style={{position:'relative',height:h-74}}>{children}</div></div></Appear>;}
