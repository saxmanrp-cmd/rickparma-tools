import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';

const html=fs.readFileSync(new URL('../invoice-creator.html',import.meta.url),'utf8');
const script=html.match(/<script>([\s\S]*?)<\/script>/)[1];
function harness() {
  const elements=new Map();
  const document={getElementById(id){
    if(!elements.has(id))elements.set(id,{value:'',innerHTML:'',textContent:'',className:'',style:{},classList:{toggle(){}}});
    return elements.get(id);
  }};
  const context=vm.createContext({document,URLSearchParams,location:{search:''},window:{location:{}},
    localStorage:{getItem(){return null},setItem(){}},setTimeout(){},alert(message){throw new Error(message)}});
  vm.runInContext(script.slice(0,script.indexOf('if (signId) {')),context);
  return {context,elements};
}
test('ACH is selectable and Save records an entered full payment once',async()=>{
  assert.match(html,/<option>ACH \/ Bank Transfer<\/option>/);
  const {context,elements}=harness();
  vm.runInContext(`activeProfile=PERSONAL_PROFILE; currentId='test'; currentInvoiceNumber=1001;
    invoices=[{id:'test',profileId:PERSONAL_PROFILE,payments:[]}];
    invoiceDates=[{id:'date1',eventDate:'2026-12-10',allDay:true}];
    events=[{...blankEvent(),dateId:'date1',eventDate:'2026-12-10',amount:'3000'}];
    payments=[];lineItems=[];`,context);
  elements.set('pay-amt',{value:'3000'});
  elements.set('pay-method',{value:'ACH / Bank Transfer'});
  let saved;
  context.fetch=async(url,opts)=>{
    if(opts?.method==='PUT'){saved=JSON.parse(opts.body);return {ok:true};}
    return {ok:true,json:async()=>({record:{invoices:[{id:'test',profileId:'rick-parma',payments:[]}]}})};
  };
  await context.saveInvoiceCore();
  assert.equal(saved.invoices[0].payments.length,1);
  assert.equal(saved.invoices[0].payments[0].method,'ACH / Bank Transfer');
  assert.equal(saved.invoices[0].payments[0].amount,3000);
  assert.equal(elements.get('pay-amt').value,'');
});

test('background refresh keeps an unsaved manual payment',async()=>{
  const {context,elements}=harness();
  vm.runInContext(`activeProfile=PERSONAL_PROFILE;
    invoices=[{id:'test',profileId:PERSONAL_PROFILE,invoiceNumber:1001,
      events:[{...blankEvent(),dateId:'date1',eventDate:'2026-12-10',amount:'3000'}],
      invoiceDates:[{id:'date1',eventDate:'2026-12-10',allDay:true}],payments:[]}];`,context);
  let resolve;
  context.refreshInvoicePayment=()=>new Promise(r=>resolve=r);
  context.editInvoice('test');
  elements.set('pay-amt',{value:'3000'});
  elements.set('pay-method',{value:'ACH / Bank Transfer'});
  context.addPayment();
  resolve({id:'test',profileId:'rick-parma',payments:[]});
  await new Promise(r=>setTimeout(r,0));
  assert.equal(vm.runInContext('payments.length',context),1);
  assert.equal(vm.runInContext('payments[0].method',context),'ACH / Bank Transfer');
});
