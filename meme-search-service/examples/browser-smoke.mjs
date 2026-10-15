// Optional UI test; uses an already installed Playwright and browser, not a runtime dependency.
import fs from 'node:fs/promises';
import {spawn} from 'node:child_process';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
const directory=await fs.mkdtemp(join(tmpdir(),'meme-ui-'));
let service;
let base=process.env.MEME_BASE_URL;
if(!base){
 service=spawn(process.env.PYTHON||'python3',['-m','meme_search','--data-dir',directory,'serve','--demo','--port','0']);
 base=await new Promise((resolve,reject)=>{service.once('error',reject);service.stdout.once('data',chunk=>resolve(chunk.toString().trim().split(' ')[3]));service.once('exit',code=>reject(Error('Server exited '+code)))});
}
process.on('exit',()=>service?.kill());
const {chromium}=await import(process.env.PLAYWRIGHT_MODULE||'playwright');
const browser=await chromium.launch({headless:true,...(process.env.BROWSER_PATH?{executablePath:process.env.BROWSER_PATH}:{})});
const page=await browser.newPage({viewport:{width:1440,height:1100}});
const errors=[];page.on('pageerror',e=>errors.push(e.message));

await page.goto(base);await page.locator('#submit').click();
await page.waitForFunction(()=>document.querySelector('#status').textContent.includes('本页'));
if(await page.locator('.card').count()<1)throw Error('No demo cards');
await page.waitForFunction(()=>[...document.images].every(i=>i.complete&&i.naturalWidth>0));
await page.screenshot({path:'artifacts/ui-desktop.png',fullPage:true});
// Rapid user changes must leave only the newest request in view.
await page.locator('[data-query="看不懂，一脸疑惑"]').click();
await page.locator('[data-query="猫咪震惊"]').click();
await page.waitForFunction(()=>document.querySelector('#status').textContent.includes('shocked'));
if(await page.locator('#query').inputValue()!=='猫咪震惊')throw Error('Stale search won');
// Empty source selection yields a clear error, then recovers.
for(const box of await page.locator('#sources input').all())await box.uncheck();
await page.locator('#submit').click();
await page.waitForFunction(()=>document.querySelector('#status').textContent.includes('sources'));
await page.locator('#sources input[value=wechat]').check();await page.locator('#submit').click();
await page.waitForFunction(()=>document.querySelector('#status').textContent.includes('本页'));
await page.setViewportSize({width:390,height:844});await page.screenshot({path:'artifacts/ui-mobile.png',fullPage:true});
if(await page.evaluate(()=>document.documentElement.scrollWidth>innerWidth))throw Error('Mobile horizontal overflow');
if(errors.length)throw Error(errors.join('\n'));
console.log(JSON.stringify({test:'browser_demo',status:'passed',checks:['desktop images loaded','latest query wins','invalid selection and recovery','mobile without overflow','no browser JS errors']},null,2));
await browser.close();service?.kill();await fs.rm(directory,{recursive:true,force:true});
