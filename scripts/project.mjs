#!/usr/bin/env node
import fs from 'node:fs/promises';
import path from 'node:path';
import readline from 'node:readline/promises';
import {fileURLToPath} from 'node:url';
import {doctor} from './doctor.mjs';
import {root,readJson,writeJson,loadConfig,initConfig,projectPath,configHash,campaignFolder,checkpointPath,history,assertNotCompleted,buildProjectPlan,assertFreshStart,formatSettings,isTaggedCampaign,assertConfiguredCampaign} from './project-config.mjs';
import {kstDate} from './lv4-vvip-core.mjs';

const usSellerCenterLogin = 'https://seller-us.tiktok.com/account/login';
const usSellerCenterHome = 'https://seller-us.tiktok.com/homepage';

async function planFor(config) {
 const tags=isTaggedCampaign(config)?null:await readJson(projectPath(config.tag_snapshot));
 return buildProjectPlan(config,tags);
}

async function attestSampleApproval(config) {
 const expected=config.expected_sample_approval??'INHERIT';
 if(expected==='INHERIT')return null;
 if(!process.stdin.isTTY)throw Error('상품별 샘플 승인 확인에는 대화형 터미널이 필요합니다.');
 const exact=`CONFIRM SAMPLE APPROVAL ${expected}`;
 console.log('TikTok 상품별 샘플 설정에서 아래 상품의 승인 방식을 직접 확인하세요.');
 for(const product of config.products)console.log(`  ${product.name} (ID ${product.id})`);
 const rl=readline.createInterface({input:process.stdin,output:process.stdout});
 try{
  if(await rl.question(`모든 상품에서 ${expected} 확인 후 "${exact}" 입력: `)!==exact)
   throw Error('상품별 샘플 승인 확인을 완료하지 않았습니다.');
  return { expected, method:'OPERATOR_IN_TIKTOK', products:config.products.map(p=>p.id) };
 }finally{rl.close();}
}

export async function main(args=process.argv.slice(2)){
 const [command='start',...flags]=args;
 if(!['start','doctor','show','login','plan','preflight','run','status'].includes(command)
    ||(flags.length&&(command!=='run'||flags.length!==1||flags[0]!=='--retry-failed')))
  throw Error('지원 명령: start, doctor, show, login, plan, preflight, run [--retry-failed], status');
 if(command==='doctor'){const result=await doctor();console.log(JSON.stringify(result,null,2));if(!result.ok)process.exitCode=1;return result;}
 const c=command==='start'?await initConfig():await loadConfig();
 if(command==='start'||command==='show'){
  if(command==='start'){const result=await doctor();console.log(JSON.stringify(result,null,2));if(!result.ok){console.log('Windows: powershell -ExecutionPolicy Bypass -File .\\setup.ps1');process.exitCode=1;}}
  console.log(formatSettings(c,await history()));
  if(command==='start')console.log('\n설치 확인 → .local/config.json에 Shop 정보 입력 → npm run login (전용 Google Chrome) → npm run config → 별도 발송 요청 후 plan/preflight/send');
  return;
 }
 const cp=checkpointPath(c),folder=campaignFolder(c);
 if(command==='status'){try{const s=await readJson(cp);console.log(JSON.stringify({campaign_id:c.campaign_id,status:s.status,counts:s.counts,tags:s.tags.map(t=>({tag:t.tag_name,status:t.status,invited:t.selected_count,delivered:t.message_delivered_count,restricted:t.message_restricted_count,unverified:t.message_unverified_count}))},null,2));}catch(e){if(e.code!=='ENOENT')throw e;console.log(JSON.stringify({campaign_id:c.campaign_id,status:'NO_LOCAL_CHECKPOINT',completed_history:(await history()).filter(r=>r.campaign_id===c.campaign_id)},null,2));}return;}
 if(command==='plan'){
  assertNotCompleted(c,await history());const state=await planFor(c);assertFreshStart(c,state);
  try{await fs.access(cp);throw Error('기존 체크포인트를 덮어쓰지 않습니다. status를 확인하거나 새 campaign_id를 지정하세요.');}catch(e){if(e.code!=='ENOENT')throw e;}
  await writeJson(cp,state);console.log(JSON.stringify({status:'PLAN_READY',checkpoint:cp,tags:state.tags.length,creators:state.tags.reduce((n,t)=>n+t.expected_count,0),send_clicks:0,share_clicks:0},null,2));return;
 }
 if(command==='run'){
  assertNotCompleted(c,await history());assertConfiguredCampaign(c);const state=await readJson(cp);assertFreshStart(c,state);
  if(state.config.project_config_hash!==configHash(c))throw Error('설정이 계획 이후 바뀌었습니다. 새 campaign_id로 계획·검증을 준비하세요.');
  const proof=await readJson(path.join(folder,'preflight.json'));if(proof.config_hash!==configHash(c)||proof.date_kst!==kstDate()||proof.status!=='PASS')throw Error('오늘의 현재 설정으로 preflight를 통과해야 합니다.');
  if(isTaggedCampaign(c)&&['AUTO','MANUAL'].includes(c.expected_sample_approval)
    &&proof.sample_approval?.expected!==c.expected_sample_approval)throw Error('상품별 샘플 승인 방식을 먼저 확인하세요.');
  const tagged=isTaggedCampaign(c);
  const {main:run}=tagged
   ?await import('./campaign-invitation-runner.mjs')
   :await import('./target-invitation-runner.mjs');
  await run(['run',...(!tagged?['--tag-family',c.tag_family]:[]),'--checkpoint',cp,'--evidence-dir',path.join(folder,'evidence'),'--apply',...flags]);
  return;
 }
 if(command==='preflight')assertConfiguredCampaign(c);
 if(command==='login'&&/^0+$/.test(c.shop_id))throw Error('.local/config.json에 실제 Shop 이름과 ID를 먼저 입력하세요.');
 const {launchProfile}=await import('./browser-profile.mjs');const context=await launchProfile();const page=context.pages()[0]||await context.newPage();page.setDefaultTimeout(30000);
 try{
  if(command==='login'){
   await page.goto(usSellerCenterLogin,{waitUntil:'domcontentloaded'});
   console.log('열린 Chrome에서 US Seller Center 로그인·OTP·CAPTCHA를 직접 완료하세요.');
   const rl=readline.createInterface({input:process.stdin,output:process.stdout});try{await rl.question('로그인을 완료한 뒤 Enter: ');}finally{rl.close();}
   await page.getByText(c.shop_name,{exact:true}).first().waitFor({state:'visible',timeout:60000});
   const url=new URL('https://affiliate-global.tiktok.com/affiliate/collaboration/target-invitation');url.searchParams.set('shop_id',c.shop_id);url.searchParams.set('shop_region',c.shop_region);await page.goto(url.toString(),{waitUntil:'domcontentloaded'});
   if(/login|passport|session_expire/i.test(page.url()))throw Error('로그인 세션을 확인하지 못했습니다.');await page.getByText('Target collaboration',{exact:true}).first().waitFor({state:'visible',timeout:60000});
   console.log('CELDYQUE US 로그인과 Target Collaboration 접근 확인 완료.\n'+formatSettings(c,await history()));return;
  }
  const state=await planFor(c);const evidence=path.join(folder,'preflight-'+Date.now());await fs.mkdir(evidence,{recursive:true});
  await page.addInitScript(()=>{window.__blockedWrites=0;document.addEventListener('click',event=>{const button=event.target.closest('button');if(button&&/^(?:Send|Share|Save draft)$/.test(button.innerText.trim())){event.preventDefault();event.stopImmediatePropagation();window.__blockedWrites++;}},true);});
  try{
   await page.goto(usSellerCenterHome,{waitUntil:'domcontentloaded'});
   await page.getByText(c.shop_name,{exact:true}).first().waitFor({state:'visible',timeout:60000});
   let offer;
   let pilot;
   let sample_approval;
   if(isTaggedCampaign(c)){
    const {prepareCampaignOffer,addTagCreators}=await import('./campaign-invitation-runner.mjs');
    offer=await prepareCampaignOffer(page,state.config);
    const saved=await readJson(cp);
    if(saved.config.project_config_hash!==configHash(c))throw Error('계획과 현재 설정이 다릅니다.');
    const target=saved.tags.find(tag=>tag.status==='PENDING'||tag.status==='FAILED');
    if(target){
     const selected=await addTagCreators(page,target.tag_name,target.expected_count,state.config);
     if(!c.allow_partial_recipients&&selected!==target.expected_count)throw Error('첫 대기 태그의 선택 가능 인원이 계획과 다릅니다.');
     pilot={tag:target.tag_name,selected};
    }
    sample_approval=await attestSampleApproval(c);
   }else{
    const {waitInvitationEditorReady,applyInvitationText,selectDate,configureInvitationOffer,verifyInvitationFields}=await import('./target-invitation-runner.mjs');
    await page.goto(state.config.duplicate_url,{waitUntil:'domcontentloaded'});await page.getByText('Create invitation',{exact:true}).first().waitFor({state:'visible',timeout:60000});if(new URL(page.url()).searchParams.get('shop_id')!==c.shop_id)throw Error('OFFER_MISMATCH: Shop ID가 다릅니다.');
    await waitInvitationEditorReady(page,state.config);await page.getByPlaceholder('Invitation name').fill(c.invitation_name);await applyInvitationText(page,c.invitation_text);await selectDate(page,state.config.valid_until);offer=await configureInvitationOffer(page,state.config);await verifyInvitationFields(page,state.config);
   }
   if(await page.evaluate(()=>window.__blockedWrites))throw Error('발송 버튼 접근이 차단됐습니다.');
   const proof={status:'PASS',date_kst:kstDate(),observed_at:new Date().toISOString(),config_hash:configHash(c),offer,pilot,sample_approval,send_clicks:0,share_clicks:0};await writeJson(path.join(folder,'preflight.json'),proof);await writeJson(path.join(evidence,'proof.json'),proof);await page.screenshot({path:path.join(evidence,'offer.png'),fullPage:true});console.log(JSON.stringify(proof,null,2));
  }catch(error){await fs.writeFile(path.join(evidence,'error.txt'),String(error.stack||error));await page.screenshot({path:path.join(evidence,'error.png'),fullPage:true}).catch(()=>{});throw error;}
 }finally{await context.close();}
}
if(process.argv[1]&&path.resolve(process.argv[1])===fileURLToPath(import.meta.url)){main().catch(error=>{console.error(error.message);process.exitCode=1;});}
