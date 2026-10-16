import type {ReactNode} from '@fourier-video/sdk';
import {abs,motion} from './Stage';

/** The student pauses, reacts late, then leaves. */
export function NailongReaction({src,at=0,hold=3,x=1390,y=440,w=390,h=440,rotate=0,children}:{src:string;at?:number;hold?:number;x?:number;y?:number;w?:number;h?:number;rotate?:number;children?:ReactNode}){
 return <motion.div animate={[
  {opacity:0,y:45,scale:.85,rotate:rotate-3,offset:0,easing:'cubic-bezier(.16,1,.3,1)'},
  {opacity:1,y:0,scale:1,rotate,offset:.12},
  {opacity:1,y:0,scale:1,rotate,offset:.46},
  {opacity:1,y:7,scale:1.025,rotate:rotate+2,offset:.57},
  {opacity:1,y:0,scale:1,rotate,offset:.68},
  {opacity:1,y:0,scale:1,rotate,offset:.9},
  {opacity:0,y:24,scale:.98,rotate,offset:1}
 ]} transition={{delay:at,duration:hold,ease:'linear',fill:'both'}} style={{...abs,left:x,top:y,width:w,height:h,zIndex:9,transformOrigin:'50% 85%',filter:'drop-shadow(0 12px 14px #0002)'}}>
  <img src={src} style={{width:w,height:h,objectFit:'contain'}}/>{children}
 </motion.div>;
}
