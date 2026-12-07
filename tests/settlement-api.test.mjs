import assert from 'node:assert/strict';
import test, {after} from 'node:test';
import {DatabaseSync} from 'node:sqlite';
import {readFileSync,readdirSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import {createServer} from 'vite';
const root=fileURLToPath(new URL('..',import.meta.url));
const vite=await createServer({appType:'custom',configFile:false,root,
  resolve:{alias:{'@':root}},server:{middlewareMode:true,hmr:false},plugins:[{
    name:'settlement-test-boundaries', enforce:'pre',
    resolveId(source,importer) {
      if(source==='cloudflare:workers') return '\0test-worker';
      if(source==='../access' && importer?.endsWith('/app/api/dashboard/route.ts'))return '\0test-access';
    },
    load(id) {
      if(id==='\0test-worker')return 'export const env = globalThis.__settlementTest.env;';
      if(id==='\0test-access')return `export class AccessError extends Error { constructor(status,message){super(message);this.status=status;} }
        export async function requireAppAccess(){return globalThis.__settlementTest.access;}
        export function assertAdmin(access){if(access.role!=='admin')throw new AccessError(403,'관리자만 변경할 수 있습니다.');}
        export async function requireMerchantAccess(){throw new AccessError(403,'test');}`;
    }
  }]});
after(()=>vite.close());
let sqlDb;
const binding={
  prepare(sql){return {
    sql,args:[],bind(...args){return {...this,args};},
    async run(){const r=sqlDb.prepare(this.sql).run(...this.args);return {success:true,meta:{changes:Number(r.changes),last_row_id:Number(r.lastInsertRowid)}};},
    async all(){return {success:true,results:sqlDb.prepare(this.sql).all(...this.args).map(row=>({...row})),meta:{}};},
    async raw(options){const statement=sqlDb.prepare(this.sql),names=statement.columns().map(c=>c.name);
      const rows=statement.all(...this.args).map(row=>names.map(n=>row[n]));return options?.columnNames?[names,...rows]:rows;},
    async first(column){const row=sqlDb.prepare(this.sql).get(...this.args);return column?row?.[column]??null:row??null;},
  };},
  async batch(statements){
    if(this.beforeBatch){const action=this.beforeBatch;this.beforeBatch=null;action();}
    sqlDb.exec('BEGIN');
    try{const out=[];for(const statement of statements)out.push(/^(UPDATE|INSERT|DELETE)/i.test(statement.sql.trim())?await statement.run():await statement.all());sqlDb.exec('COMMIT');return out;}
    catch(error){sqlDb.exec('ROLLBACK');throw error;}
  }
};
globalThis.__settlementTest={env:{DB:binding},access:{userId:'test-admin',email:'test@example.test',displayName:'테스트',role:'admin',dealerId:null}};
const route=await vite.ssrLoadModule('/app/api/dashboard/route.ts');
const {captureSettlementSnapshot:capture,settlementCalculationKey:key,settlementCheck:check}=await vite.ssrLoadModule('/app/settlement-snapshot.ts');
function fixture(){
  sqlDb?.close();sqlDb=new DatabaseSync(':memory:');binding.beforeBatch=null;
  for(const name of readdirSync(root+'/drizzle').filter(n=>n.endsWith('.sql')).sort())sqlDb.exec(readFileSync(root+'/drizzle/'+name,'utf8'));
  sqlDb.exec(`INSERT INTO dealers (id,name,advance_enabled) VALUES (1,'테스트 딜러',1);
    INSERT INTO dealer_rules (dealer_id,effective_from,cost_share_rate,profit_share_rate) VALUES (1,'2025-01-01',50,50);
    INSERT INTO products (id,name,category) VALUES (1,'테스트 제품','포스');
    INSERT INTO product_costs (id,product_id,unit_cost,condition,effective_from) VALUES (1,1,50000,'신품','2025-01-01');
    INSERT INTO merchants (id,name,business_number,dealer_id,install_date) VALUES (1,'테스트 가맹점','TEST-001',1,'2026-09-10');
    INSERT INTO installations (id,merchant_id,product_id,quantity,unit_cost_snapshot,contract_install_at,condition,source,transaction_classification) VALUES (1,1,1,1,50000,'2026-09-10','신품','manual','임대');
    INSERT INTO payer_accounts (id,merchant_id,payer_number,monthly_charge,start_month) VALUES (1,1,'TEST-PAYER',100000,'2026-09');
    INSERT INTO payments (id,payer_account_id,merchant_id,billing_month,payment_date,gross_amount,supply_amount,vat_amount,source_file,external_key,created_at) VALUES (1,1,1,'2026-09','2026-09-20',110000,100000,10000,'test-fixture.xlsx','test-001','2026-09-20');`);
  globalThis.__settlementTest.access.role='admin';
}
after(()=>sqlDb?.close());
const getData=async()=>{const response=await route.GET();const data=await response.json();assert.equal(response.status,200,JSON.stringify(data));return data;};
async function post(body){const response=await route.POST(new Request('https://test.example/api/dashboard',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)}));return {status:response.status,data:await response.json()};}
const saveBody=(data,extra={})=>({action:'saveMonthlySettlementStatus',dealerId:1,settlementMonth:'2026-09',paid:true,
  expectedUpdatedAt:data.monthlySettlementStatuses[0]?.updatedAt??null,
  expectedCalculationKey:key(capture(data,1,'2026-09','')), ...extra});
test('dealer VAT defaults on, can be disabled, and survives an older settings request',async()=>{
  fixture();
  const before=await getData();
  assert.equal(before.dealers[0].settlementVatEnabled,true);
  assert.equal(capture(before,1,'2026-09','').totals.finalSettlement,27500);
  const settings={action:'saveDealer',dealerId:1,name:'테스트 딜러'};
  assert.equal((await post({...settings,settlementVatEnabled:'off'})).status,400);
  let updated=await post({...settings,settlementVatEnabled:false});
  assert.equal(updated.status,201,JSON.stringify(updated.data));
  assert.equal(updated.data.dealers[0].settlementVatEnabled,false);
  assert.equal(capture(updated.data,1,'2026-09','').totals.finalSettlement,25000);
  updated=await post(settings);
  assert.equal(updated.status,201);
  assert.equal(updated.data.dealers[0].settlementVatEnabled,false);
});
test('administrator saves VAT-exclusive VAN handling by effective month',async()=>{
  fixture();
  const request={action:'createRule',dealerId:1,effectiveFrom:'2026-10-01',costShareRate:40,profitShareRate:60,
    vanSettingsMode:'custom',vanFixedAmount:100000,vanShareRate:0};
  assert.equal((await post({...request,vanFixedTiming:'unknown'})).status,400);
  const response=await post({...request,vanFixedTiming:'afterVat'});
  assert.equal(response.status,201,JSON.stringify(response.data));
  const saved=response.data.rules.find(rule=>rule.effectiveFrom===request.effectiveFrom);
  assert.equal(saved.vanFixedAfterVat,true);
  assert.equal(saved.vanShareRate,0);
  assert.equal(response.data.rules.find(rule=>rule.effectiveFrom==='2025-01-01').vanFixedAfterVat,false);
  assert.equal((await post({...request,vanFixedTiming:'beforeVat'})).status,201);
  assert.equal((await getData()).rules.find(rule=>rule.id===saved.id).vanFixedAfterVat,false);
});
test('promotion amount is scoped to the dealer, can be cleared, and survives turning the feature off',async()=>{
  fixture();
  const settings={action:'saveDealer',dealerId:1,name:'테스트 딜러'};
  const promotion={action:'saveMerchantPromotionRevenue',merchantId:1,promotionRevenue:10000};
  const before=await getData();
  assert.equal(before.dealers[0].promotionRevenueEnabled,false);
  assert.equal((await post(promotion)).status,400);
  assert.equal((await post({...settings,promotionRevenueEnabled:'on'})).status,400);
  assert.equal((await post({...settings,promotionRevenueEnabled:true})).status,201);
  for (const invalid of [-1,1.5,'10000',Number.MAX_SAFE_INTEGER+1,undefined]) {
    assert.equal((await post({...promotion,promotionRevenue:invalid})).status,400);
  }
  assert.equal((await post({...promotion,merchantId:99})).status,404);
  assert.equal((await post(settings)).data.dealers[0].promotionRevenueEnabled,true);
  assert.equal((await post(promotion)).data.merchants[0].promotionRevenue,10000);
  globalThis.__settlementTest.access.role='dealer';
  assert.equal((await post({...promotion,promotionRevenue:null})).status,403);
  globalThis.__settlementTest.access.role='admin';
  let result=await post({...settings,promotionRevenueEnabled:false});
  assert.equal(result.data.merchants[0].promotionRevenue,null);
  result=await post({...settings,promotionRevenueEnabled:true});
  assert.equal(result.data.merchants[0].promotionRevenue,10000);
  assert.equal((await post({...promotion,promotionRevenue:null})).data.merchants[0].promotionRevenue,null);
});
test('promotions reduce installation cost once without changing the VAN payout',async()=>{
  fixture();
  sqlDb.exec(`UPDATE dealer_rules SET cost_share_rate=100,van_share_rate=20,van_fixed_amount=10000,van_fixed_after_vat=1;
    INSERT INTO merchants (id,name,business_number,dealer_id,install_date) VALUES (2,'추가 가맹점','TEST-002',1,'2026-09-10');
    INSERT INTO van_settlements (id,dealer_id,settlement_month,van_company,van_fee,source_file,created_at,updated_at)
      VALUES (1,1,'2026-09','테스트 VAN',200000,'test','2026-09-01','2026-09-01');`);
  const {createSettlementCalculator}=await vite.ssrLoadModule('/app/settlement-calculation.ts');
  const before=await getData();
  const monthly=(data,start='2026-09',end=start)=>createSettlementCalculator(data,1).metricsFor(start,end);
  const original=capture(before,1,'2026-09','');
  await post({action:'saveDealer',dealerId:1,name:'테스트 딜러',promotionRevenueEnabled:true});
  assert.equal(key(capture(await getData(),1,'2026-09','')),key(original));
  const {data}=await post({action:'saveMerchantPromotionRevenue',merchantId:1,promotionRevenue:10000});
  const applied=monthly(data);
  assert.equal(applied.promotionRevenue,10000);
  assert.equal(applied.revenue,300000);
  assert.equal(applied.netInstallationCost,40000);
  assert.equal(applied.dealerCost,40000);
  assert.equal(applied.merchantCosts.get(1).dealerCost,40000);
  assert.equal(applied.dealerProfit,88000);
  assert.equal(applied.dealerProfitFromVanFees,48000);
  assert.deepEqual(applied.vanPayouts,monthly(before).vanPayouts);
  assert.equal(applied.settlementSupply,48000);
  assert.equal(applied.finalSettlement,62800);
  assert.equal(applied.vanFixedAfterVat,10000);
  const noVanRecords=monthly({...data,vanSettlements:[]});
  assert.equal(noVanRecords.dealerCost,40000);
  assert.equal(noVanRecords.netInstallationCost,40000);
  assert.equal(monthly(data,'2026-10').promotionRevenue,0);
  assert.equal(monthly(data,'2026-09','2026-10').promotionRevenue,10000);
  const current=capture(data,1,'2026-09','2026-09-28T00:00:00Z');
  assert.equal(current.lines.find(row=>row.key==='promotion:1').fields['프로모션 수익'],10000);
  assert.equal(current.lines.find(row=>row.key==='installation:1').fields['원가 분담율'],100);
  assert.equal(current.lines.find(row=>row.key==='vanPayout:2026-09').fields['딜러 지급액'],48000);
  assert.ok(!current.lines.some(row=>row.key==='promotion:2'));
  const prior={...current,totals:{...current.totals,revenue:310000}};
  assert.equal(check({paid:true,paidSnapshot:JSON.stringify(prior)},current).state,'unchanged');
});
test('merchant promotion types preserve legacy amounts and update one aggregate atomically',async()=>{
  fixture();
  const {createSettlementCalculator}=await vite.ssrLoadModule('/app/settlement-calculation.ts');
  const settings={action:'saveDealer',dealerId:1,name:'테스트 딜러'};
  const createType=(name)=>post({action:'createPromotionType',name});
  assert.equal((await createType('  신규   설치  ')).status,201);
  assert.equal((await createType('신규 설치')).status,409);
  const catalog=(await createType('기간 한정')).data.promotionTypes;
  const a=catalog.find((row)=>row.name==='신규 설치').id;
  const b=catalog.find((row)=>row.name==='기간 한정').id;
  assert.equal((await post({...settings,promotionRevenueEnabled:true})).status,201);
  await post({action:'saveMerchantPromotionRevenue',merchantId:1,promotionRevenue:8000});
  const save=(promotionItems, merchant={})=>post({
    action:'saveMerchantPromotionItems',merchantId:1,promotionItems,
    expectedItems:merchant.promotionItems??null,expectedTotal:merchant.promotionRevenue??8000,
  });
  const older=(await getData()).merchants[0];
  assert.equal(older.promotionRevenue,8000);
  assert.equal(older.promotionItems,null);
  assert.equal((await save([{typeId:a,amount:0},{typeId:a,amount:1}])).status,400);
  assert.equal((await save([{typeId:999,amount:100}])).status,400);
  assert.equal((await save([{typeId:0,amount:8001}])).status,400);
  assert.equal((await save([{typeId:0,amount:8000},{typeId:a,amount:2000}])).data.merchants[0].promotionRevenue,10000);
  assert.equal((await save([{typeId:a,amount:9000}])).status,409);
  const current=(await getData()).merchants[0];
  const items=[{typeId:a,amount:12000},{typeId:b,amount:8000}];
  const updated=await save(items,current);
  assert.equal(updated.status,201);
  assert.deepEqual(JSON.parse(updated.data.merchants[0].promotionItems),items);
  assert.equal(updated.data.merchants[0].promotionRevenue,20000);
  const calc=createSettlementCalculator(updated.data,1);
  assert.equal(calc.metricsFor('2026-09','2026-09').promotionRevenue,20000);
  assert.equal(calc.metricsFor('2026-10','2026-10').promotionRevenue,0);
  const hidden=await post({...settings,promotionRevenueEnabled:false});
  assert.equal(hidden.data.merchants[0].promotionItems,null);
  assert.equal(createSettlementCalculator(hidden.data,1).metricsFor('2026-09','2026-09').promotionRevenue,0);
  assert.equal((await save([],updated.data.merchants[0])).status,409);
  await post({...settings,promotionRevenueEnabled:true});
  assert.equal((await save([],updated.data.merchants[0])).data.merchants[0].promotionRevenue,null);
  globalThis.__settlementTest.access.role='dealer';
  assert.equal((await createType('딜러 수정')).status,403);
  assert.equal((await save(items)).status,403);
});
test('dealer column selections survive a later settings update that omits visibility',async()=>{
  fixture();
  const settings={action:'saveDealer',dealerId:1,name:'테스트 딜러'};
  const choices={
    merchantDetailInstallationColumns:['installDate','productName'],
    merchantListColumns:['installedProducts'],
    settlementListColumns:[],
  };
  assert.equal((await post({...settings,...choices})).status,201);
  const data=(await post(settings)).data;
  for (const [key,value] of Object.entries(choices)) assert.deepEqual(JSON.parse(data.dealers[0][key]),value);
});
test('direct cost input survives catalogue defaults and zero input differs from missing input',async()=>{
  fixture();
  sqlDb.exec(`UPDATE products SET direct_cost_allowed=1;
    UPDATE installations SET unit_cost_snapshot=790000,unit_cost_overridden=1,quantity=2;
    UPDATE product_costs SET unit_cost=0;`);
  const {createSettlementCalculator}=await vite.ssrLoadModule('/app/settlement-calculation.ts');
  let data=await getData();
  assert.equal(data.installations[0].unitCostSnapshot,790000);
  assert.equal(data.installations[0].unitCostRegistered,true);
  assert.equal(createSettlementCalculator(data,1).metricsFor('2026-09','2026-09').cost,1580000);
  sqlDb.exec('UPDATE installations SET unit_cost_snapshot=0,unit_cost_overridden=0');
  data=await getData();
  assert.equal(data.installations[0].unitCostSnapshot,0);
  assert.equal(data.installations[0].unitCostRegistered,true);
  sqlDb.exec('DELETE FROM product_costs WHERE product_id=1');
  data=await getData();assert.equal(data.installations[0].unitCostRegistered,false);
  sqlDb.exec('UPDATE installations SET unit_cost_overridden=1');
  data=await getData();assert.equal(data.installations[0].unitCostRegistered,true);
  sqlDb.exec('UPDATE installations SET is_from_asset=1,unit_cost_snapshot=790000');
  data=await getData();assert.equal(data.installations[0].unitCostSnapshot,0);
});
test('legacy CMS starts are read from the month after installation without rewriting records',async()=>{
  fixture();
  sqlDb.exec(`UPDATE payer_accounts SET label='Salesforce CMS · VAT 별도',start_month='2026-09'`);
  const {createSettlementCalculator}=await vite.ssrLoadModule('/app/settlement-calculation.ts');
  const data=await getData();
  assert.equal(data.payerAccounts[0].startMonth,'2026-10');
  const calc=createSettlementCalculator(data,1);
  assert.equal(calc.metricsFor('2026-09','2026-09').expected,0);
  assert.equal(calc.metricsFor('2026-10','2026-10').expected,100000);
  assert.equal(sqlDb.prepare('SELECT start_month FROM payer_accounts').get().start_month,'2026-09');
});
test('dealer and viewer cannot run any dashboard mutation or alter stored business data',async()=>{
  fixture();
  const actions=[...readFileSync(root+'/app/api/dashboard/route.ts','utf8').matchAll(/action === "([^"]+)"/g)].map(match=>match[1]);
  assert.ok(actions.includes('createMerchant') && actions.includes('createInstallation') && actions.includes('createPayerAccount') && actions.includes('importPayments'));
  const before=sqlDb.prepare('SELECT total_changes() AS n').get().n;
  for(const role of ['dealer','viewer']) {
    globalThis.__settlementTest.access.role=role;
    globalThis.__settlementTest.access.dealerId=role==='dealer'?1:null;
    for(const action of new Set(actions)) {
      const response=await post({action,merchantId:1,dealerId:1,installationId:1,id:1,payerNumber:'DENIED',name:'DENIED'});
      assert.equal(response.status,403,`${role}: ${action}`);
    }
    const malformed=await route.POST(new Request('https://test.example/api/dashboard',{method:'POST',body:'invalid-json'}));
    assert.equal(malformed.status,403);
  }
  assert.equal(sqlDb.prepare('SELECT total_changes() AS n').get().n,before);
});
test('dealer read access retains own data and excludes other dealers',async()=>{
  fixture();
  sqlDb.exec(`INSERT INTO dealers (id,name) VALUES (2,'다른 딜러');
    INSERT INTO merchants (id,name,business_number,dealer_id,install_date) VALUES (2,'다른 가맹점','TEST-002',2,'2026-09-10');
    INSERT INTO installations (id,merchant_id,product_id,quantity,unit_cost_snapshot,contract_install_at) VALUES (2,2,1,1,50000,'2026-09-10');
    INSERT INTO payer_accounts (id,merchant_id,payer_number,monthly_charge,start_month) VALUES (2,2,'OTHER-PAYER',100000,'2026-09');
    INSERT INTO payments (id,payer_account_id,merchant_id,billing_month,payment_date,gross_amount,supply_amount,vat_amount,source_file,external_key,created_at) VALUES (2,2,2,'2026-09','2026-09-20',110000,100000,10000,'other.xlsx','other-001','2026-09-20');`);
  globalThis.__settlementTest.access.role='dealer';
  globalThis.__settlementTest.access.dealerId=1;
  const data=await getData();
  assert.deepEqual(data.dealers.map(row=>row.id),[1]);
  for(const key of ['merchants','installations','payerAccounts','payments']) assert.deepEqual(data[key].map(row=>row.id),[1],key);
  assert.deepEqual(data.members,[]);
});
test('administrator can register, list and update a viewer without assigning a dealer',async()=>{
  fixture();
  let response=await post({action:'saveMember',email:'Reader@Example.test',role:'viewer',dealerId:1});
  assert.equal(response.status,201,JSON.stringify(response.data));
  let member=response.data.members.find(member=>member.email==='reader@example.test');
  assert.ok(member);assert.equal(member.role,'viewer');assert.equal(member.dealerId,null);
  const memberId=member.id;
  response=await post({action:'saveMember',memberId,role:'dealer',dealerId:1});
  assert.equal(response.status,201);assert.equal(response.data.members.find(member=>member.id===memberId).dealerId,1);
  response=await post({action:'saveMember',memberId,role:'viewer',dealerId:1});
  assert.equal(response.status,201);member=response.data.members.find(member=>member.id===memberId);
  assert.equal(member.role,'viewer');assert.equal(member.dealerId,null);
  assert.equal((await post({action:'saveMember',email:'READER@example.test',role:'viewer'})).status,400);
  assert.equal((await post({action:'saveMember',email:'other@example.test',role:'owner'})).status,400);
  globalThis.__settlementTest.access.role='viewer';
  assert.equal((await post({action:'saveMember',memberId,role:'admin'})).status,403);
});
test('adding viewer role does not allow demoting the current or final administrator',async()=>{
  fixture();
  sqlDb.exec("INSERT INTO dealer_members (id,user_id,email,role) VALUES (1,'test-admin','test@example.test','admin')");
  assert.equal((await post({action:'saveMember',memberId:1,role:'viewer'})).status,400);
  sqlDb.exec("UPDATE dealer_members SET user_id='other-admin',email='other@example.test'");
  assert.equal((await post({action:'saveMember',memberId:1,role:'viewer'})).status,400);
  assert.equal(sqlDb.prepare('SELECT role FROM dealer_members WHERE id=1').get().role,'admin');
});
test('API saves the server-calculated amount, detects repricing, preserves it during metadata edits and acknowledgment',async()=>{
  fixture();const before=await getData();
  let response=await post(saveBody(before));assert.equal(response.status,201);
  const original=response.data.monthlySettlementStatuses[0].paidSnapshot;
  assert.equal(JSON.parse(original).totals.finalSettlement,27500);
  assert.equal(check(response.data.monthlySettlementStatuses[0],capture(response.data,1,'2026-09','')).state,'unchanged');
  response=await post({action:'updateCost',costId:1,productId:1,unitCost:70000,condition:'신품',effectiveFrom:'2025-01-01'});
  assert.equal(response.status,201);
  assert.equal(check(response.data.monthlySettlementStatuses[0],capture(response.data,1,'2026-09','')).difference,-11000);
  response=await post(saveBody(response.data,{memo:'메모만 수정',settlementDate:'2026-10-06'}));assert.equal(response.status,201);
  assert.equal(response.data.monthlySettlementStatuses[0].paidSnapshot,original);
  const status=response.data.monthlySettlementStatuses[0];
  response=await post({action:'acknowledgeSettlementChanges',dealerId:1,settlementMonth:'2026-09',expectedUpdatedAt:status.updatedAt,
    expectedCalculationKey:key(capture(response.data,1,'2026-09',''))});assert.equal(response.status,201);
  assert.equal(response.data.monthlySettlementStatuses[0].paidSnapshot,original);
  assert.equal(check(response.data.monthlySettlementStatuses[0],capture(response.data,1,'2026-09','')).state,'unchanged');
});
test('stale calculation and stale status are rejected instead of silently saving a different baseline',async()=>{
  fixture();const before=await getData();
  sqlDb.exec('UPDATE product_costs SET unit_cost=70000');
  assert.equal((await post(saveBody(before))).status,409);
  assert.equal(sqlDb.prepare('SELECT COUNT(*) AS n FROM monthly_settlement_statuses').get().n,0);
  const current=await getData();assert.equal((await post(saveBody(current))).status,201);
  assert.equal((await post(saveBody(current))).status,409);
});
test('older paid records get an explicitly marked current baseline only on administrator request',async()=>{
  fixture();sqlDb.exec(`INSERT INTO monthly_settlement_statuses (dealer_id,settlement_month,paid,created_at,updated_at) VALUES (1,'2026-09',1,'old','old');`);
  let data=await getData();assert.equal(check(data.monthlySettlementStatuses[0],capture(data,1,'2026-09','')).state,'missing');
  const response=await post({action:'acknowledgeSettlementChanges',dealerId:1,settlementMonth:'2026-09',expectedUpdatedAt:'old',expectedCalculationKey:key(capture(data,1,'2026-09',''))});
  assert.equal(response.status,201);assert.equal(JSON.parse(response.data.monthlySettlementStatuses[0].paidSnapshot).kind,'legacy');
});
test('dealer and viewer accounts cannot record or acknowledge payment snapshots',async()=>{
  fixture();const data=await getData();
  for(const role of ['dealer','viewer']){globalThis.__settlementTest.access.role=role;
    assert.equal((await post(saveBody(data))).status,403);
    assert.equal((await post({action:'acknowledgeSettlementChanges',dealerId:1,settlementMonth:'2026-09'})).status,403);
  }
});
test('lost status lease does not allocate installment components or overwrite the competing status',async()=>{
  fixture();sqlDb.exec(`UPDATE installations SET transaction_classification='할부구매',fixing=100000,fixing_payment_status='입금완료',fixing_payment_date='2026-09-10';
    INSERT INTO monthly_settlement_statuses (dealer_id,settlement_month,paid,created_at,updated_at) VALUES (1,'2026-09',0,'old','old');`);
  const data=await getData();binding.beforeBatch=()=>sqlDb.exec("UPDATE monthly_settlement_statuses SET updated_at='other-admin'");
  const response=await post(saveBody(data));assert.equal(response.status,409);
  assert.equal(sqlDb.prepare('SELECT fixing_settlement_month AS value FROM installations WHERE id=1').get().value,null);
  assert.equal(sqlDb.prepare('SELECT paid_snapshot AS value FROM monthly_settlement_statuses').get().value,null);
});

test('payment allocation and the stored installment baseline agree, and metadata edits do not allocate later components',async()=>{
  fixture();sqlDb.exec(`UPDATE installations SET transaction_classification='할부구매',fixing=100000,fixing_payment_status='입금완료',fixing_payment_date='2026-09-10';`);
  const before=await getData(), preview=capture(before,1,'2026-09','');
  let response=await post(saveBody(before));assert.equal(response.status,201);
  const original=response.data.monthlySettlementStatuses[0].paidSnapshot;
  assert.equal(response.data.installations[0].fixingSettlementMonth,'2026-09');
  assert.equal(JSON.parse(original).totals.finalSettlement,preview.totals.finalSettlement);
  assert.equal(check(response.data.monthlySettlementStatuses[0],capture(response.data,1,'2026-09','')).state,'unchanged');
  sqlDb.exec(`UPDATE installations SET incentive=10000,incentive_payment_status='입금완료',incentive_payment_date='2026-09-15';`);
  const changed=await getData();response=await post(saveBody(changed,{memo:'날짜/메모만 수정'}));assert.equal(response.status,201);
  assert.equal(response.data.monthlySettlementStatuses[0].paidSnapshot,original);
  assert.equal(response.data.installations[0].incentiveSettlementMonth,null);
  assert.equal(check(response.data.monthlySettlementStatuses[0],capture(response.data,1,'2026-09','')).state,'changed');
});

test('admin can save manual VAN parameters per dealer and effective month; duplicate dates update',async()=>{
  fixture();
  const body={action:'createRule',dealerId:1,effectiveFrom:'2026-07-01',costShareRate:50,profitShareRate:50,
    vanSettingsMode:'custom',vanFixedAmount:100000,vanShareRate:30,vanCombineJulyAugust:true};
  assert.equal((await post(body)).status,201);
  assert.equal((await post({...body,vanFixedAmount:80000})).status,201);
  const data=await getData(), rules=data.rules.filter(r=>r.effectiveFrom==='2026-07-01');
  assert.equal(rules.length,1);assert.equal(rules[0].vanFixedAmount,80000);
  assert.equal(rules[0].vanShareRate,30);assert.equal(rules[0].vanCombineJulyAugust,true);
  assert.equal(data.rules.find(r=>r.effectiveFrom==='2025-01-01').vanShareRate,null);
  for(const override of [{vanFixedAmount:-1},{vanFixedAmount:1.5},{vanShareRate:101},{vanShareRate:''},{effectiveFrom:'2026-07-02'},{dealerId:99}])
    assert.ok((await post({...body,...override})).status>=400);
  globalThis.__settlementTest.access.role='dealer';
  assert.equal((await post(body)).status,403);
});
