import {defineReact,defineSchema,field,FourierMotion,motion,useFourierContext} from '@fourier-video/sdk';
import lab from '../assets/nailong/student-lab.png';

export default defineReact({
 name:'NailongLab',schema:defineSchema({seconds:field.number({default:10,min:.1,max:180})}),
 component({props}){
  const {width,height}=useFourierContext();
  return <FourierMotion><div style={{width,height,overflow:'hidden',position:'relative',background:'#4f5343'}}>
   <motion.img src={lab} animate={[{scale:1.015,x:0,y:0,offset:0},{scale:1.025,x:1,y:0,offset:.42},{scale:1.025,x:-1,y:1,offset:.425},{scale:1.06,x:0,y:0,offset:1}]} transition={{duration:props.seconds,ease:'linear'}} style={{width:'100%',height:'100%',objectFit:'cover',filter:'saturate(.65) contrast(.92)'}}/>
   <div style={{position:'absolute',inset:0,background:'repeating-linear-gradient(transparent 0 3px,#18201420 3px 4px)',boxShadow:'inset 0 0 35px #18201470'}}/>
   <motion.div animate={{y:height+30}} transition={{duration:4.7,repeat:Math.ceil(props.seconds/4.7),ease:'linear'}} style={{position:'absolute',left:0,top:-30,width:'100%',height:16,background:'#d3d6bf0c'}}/>
  </div></FourierMotion>;
 },
 designPreview(){return {props:{seconds:10},composition:{width:675,height:478,durationSeconds:10},player:{background:'#4f5343',loop:true}};}
});
