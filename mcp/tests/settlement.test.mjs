import test from 'node:test';
import assert from 'node:assert/strict';
import { fixture, testEnv, identity, month } from './fixture.mjs';
import { validateAdmin, validateRange, assertBrowserOrigin } from '../src/policy.ts';
import { camelRow, normalizeDashboard, costOrigin, loadDashboard, searchMerchants } from '../src/data.ts';
import { settlementSummary, settlementIssues, calculationWarnings, explanationRows, paidChanges } from '../src/settlement.ts';
import { captureSettlementSnapshot } from '../../app/settlement-snapshot.ts';
import { createSettlementCalculator } from '../../app/settlement-calculation.ts';

test('inactive, dealer, duplicate and replaced members cannot gain administrator access',()=>{
  const row={id:1,email:' Admin@Example.Test ',role:'admin',active:1};
  assert.equal(validateAdmin([row],identity.email,1).memberId,1);
  for(const rows of [[],[{...row,active:0}],[{...row,role:'dealer'}],[row,row],[{...row,id:2}]])
    assert.throws(()=>validateAdmin(rows,identity.email,1));
});
test('invalid dates, reversed periods, more than 12 months and untrusted origins fail',()=>{
  assert.deepEqual(validateRange('2026-01','2026-12'),{start:'2026-01',end:'2026-12'});
  for(const [a,b] of [['2026-13',month],[month,'2026-08'],['2025-09',month],['2026-9',month]]) assert.throws(()=>validateRange(a,b));
  assert.throws(()=>assertBrowserOrigin(new Request('https://mcp.example.test',{headers:{origin:'https://evil.example'}}),'https://mcp.example.test'));
});
test('D1 normalization preserves real zero costs, precedence, effective date and CMS supply amount',()=>{
  const data=fixture();data.installations[0].source='salesforce';data.installations[0].lastSyncedAt=null;data.installations[0].salesAmount=110000;
  data.costs=[{productId:1,condition:'신품',effectiveFrom:'2025-01-01',unitCost:90000}];
  data.dealerCategoryCosts=[{dealerId:1,productCategory:'포스',condition:'신품',effectiveFrom:'2025-01-01',unitCost:80000}];
  data.dealerProductCosts=[{dealerId:1,productId:1,condition:'신품',effectiveFrom:'2026-10-01',unitCost:99999},{dealerId:1,productId:1,condition:'신품',effectiveFrom:'2025-01-01',unitCost:0}];
  data.payerAccounts[0].label='Salesforce CMS';data.payerAccounts[0].monthlyCharge=110000;
  const normalized=normalizeDashboard(data);
  assert.equal(normalized.installations[0].unitCostSnapshot,0);assert.equal(normalized.installations[0].unitCostRegistered,true);
  assert.equal(normalized.installations[0].salesAmount,100000);assert.equal(normalized.payerAccounts[0].monthlyCharge,100000);
  assert.equal(costOrigin(normalized,normalized.installations[0]),'딜러별 제품 원가 이력');
  assert.ok(!settlementIssues(normalized,1,month,month,testEnv()).issues.some(x=>x.code==='cost_unregistered'));
  assert.equal(data.installations[0].salesAmount,110000);
});
test('MCP SQL loader and explanation match the website amount; payment month uses payment date',async()=>{
  const env=testEnv();const data=await loadDashboard(env.DB,1,identity);
  const answer=settlementSummary(data,1,month,month,env);
  assert.equal(answer.totals.finalSettlement,27500);
  assert.equal(answer.totals.finalSettlement,createSettlementCalculator(data,1).metricsFor(month,month).finalSettlement);
  assert.equal(answer.calculationSteps.length,3);assert.match(answer.calculationBasis.payment,/납입일/);
  const rows=explanationRows(data,1,month,month,env,1);const payment=rows.find(x=>x.key==='payment:1');
  assert.equal(payment.billingMonth,'2026-08');assert.equal(payment.paymentDate,'2026-09-20');
  assert.equal(payment.fields['수익 배분율'],50);
  assert.ok(env.DB.queries.every(q=>/^SELECT/.test(q)));
});
test('LIKE wildcards and SQL-like input are literals, not extra queries',async()=>{
  const env=testEnv();assert.equal((await searchMerchants(env.DB,"%' OR 1=1 --",1,0,20)).rows.length,0);
  assert.equal((await searchMerchants(env.DB,'가맹점',1,0,20)).rows.length,1);
  assert.equal((await searchMerchants(env.DB,'%',1,0,20)).rows.length,0);
});
test('advance is deducted after VAT and cancellation penalties apply the actual 50% rule',()=>{
  const data=fixture();data.advancePayments=[{dealerId:1,settlementMonth:month,amount:5000}];
  data.cancellationPenalties=[{id:1,dealerId:1,merchantId:1,salesforceCaseId:'case-1',caseNumber:'0001',status:'해지완료',amount:20001,paymentDate:'2026-09-25'}];
  const result=settlementSummary(data,1,month,month,testEnv());
  assert.equal(result.totals.dealerProfit,60001);assert.equal(result.totals.finalSettlement,33501);
  assert.match(result.calculationBasis.penalty,/50%/);
});
test('dealer VAT OFF is read as false and does not add VAT to the VAN share',()=>{
  const data=fixture();
  Object.assign(data.dealers[0],camelRow({settlement_vat_enabled:0}));
  data.dealers[0].vanSettlementEnabled=true;
  data.installations=[];
  data.payments=[];
  Object.assign(data.rules[0],{vanFixedAmount:100000,vanShareRate:50,vanFixedAfterVat:true});
  data.vanSettlements=[{id:1,dealerId:1,settlementMonth:month,vanFee:200000}];
  data.advancePayments=[{id:1,dealerId:1,settlementMonth:month,amount:100000}];
  const result=settlementSummary(data,1,month,month,testEnv());
  assert.equal(result.dealerSettings.settlementVat,false);
  assert.equal(result.totals.finalSettlement,50000);
  assert.equal(result.totals.settlementVat,0);
  assert.ok(!result.calculationSteps.some(row=>row.formula.includes("VAT")));
});
test('unallocated past installments are visible as payment transition changes without altering data',()=>{
  const data=fixture();data.installations[0]={...data.installations[0],transactionClassification:'할부구매',contractInstallAt:'2026-08-01',fixing:100000,fixingPaymentStatus:'입금완료'};
  const before=JSON.stringify(data);const warnings=calculationWarnings(data,1,month,month);
  assert.ok(warnings.some(x=>x.code==='payment_transition_changes_total'&&x.impact===55000));assert.equal(JSON.stringify(data),before);
  assert.ok(explanationRows(data,1,month,month,testEnv()).some(x=>String(x.why).includes('과거 설치')));
});
test('MCP excludes promotions from total revenue and applies them to final settlement',()=>{
  const data=fixture();
  Object.assign(data.dealers[0],camelRow({promotion_revenue_enabled:1}));
  Object.assign(data.merchants[0],camelRow({promotion_revenue:10000}));
  const env=testEnv();
  const result=settlementSummary(data,1,month,month,env);
  assert.equal(result.totals.promotionRevenue,10000);
  assert.equal(result.totals.equipmentInstallationCost,50000);
  assert.equal(result.totals.installationCost,40000);
  assert.equal(result.totals.promotionCostReduction,5000);
  assert.equal(result.totals.revenue,100000);
  assert.equal(result.totals.dealerProfit,50000);
  assert.equal(result.totals.dealerCost,20000);
  assert.equal(result.totals.finalSettlement,33000);
  assert.equal(result.totals.finalSettlement,createSettlementCalculator(data,1).metricsFor(month,month).finalSettlement);
  assert.equal(explanationRows(data,1,month,month,env,1).find(row=>row.key==='promotion:1').fields['프로모션 수익'],10000);
});
test('Daenu cost is identical for missing VAN records and a reported VAN fee',()=>{
  const data=fixture();
  Object.assign(data.dealers[0],{promotionRevenueEnabled:true,vanSettlementEnabled:true});
  Object.assign(data.rules[0],{costShareRate:100,vanFixedAmount:100000,vanShareRate:50,vanFixedAfterVat:true});
  Object.assign(data.merchants[0],{promotionRevenue:520000});
  Object.assign(data.installations[0],{unitCostSnapshot:779000});
  data.payments=[];
  data.advancePayments=[{id:1,dealerId:1,settlementMonth:month,amount:100000}];
  const env=testEnv();
  const withoutVan=settlementSummary(data,1,month,month,env);
  assert.equal(withoutVan.totals.installationCost,259000);
  assert.equal(withoutVan.totals.dealerCost,259000);
  assert.equal(withoutVan.totals.dealerProfit,0);
  data.vanSettlements=[{id:1,dealerId:1,settlementMonth:month,vanFee:500000}];
  const withVan=settlementSummary(data,1,month,month,env);
  assert.equal(withVan.totals.installationCost,259000);
  assert.equal(withVan.totals.dealerCost,259000);
  assert.equal(withVan.totals.dealerProfit,200000);
  assert.equal(withVan.totals.revenue,500000);
  data.dealers[0].promotionRevenueEnabled=false;
  const promotionOff=settlementSummary(data,1,month,month,env);
  assert.equal(promotionOff.totals.installationCost,779000);
  assert.deepEqual(promotionOff.vanPayouts,withVan.vanPayouts);
});
test('period VAT rounding differences are disclosed with the exact impact',()=>{
  const data=fixture();data.installations=[];data.rules[0].profitShareRate=100;
  data.payments=[{...data.payments[0],supplyAmount:5,paymentDate:'2026-08-01'},{...data.payments[0],id:2,supplyAmount:5,paymentDate:'2026-09-01'}];
  assert.ok(calculationWarnings(data,1,'2026-08',month).some(x=>x.code==='period_rounding_difference'&&x.impact===-1));
});
test('missing paid snapshot cannot invent the original amount; later changes use the immutable payment snapshot',()=>{
  const data=fixture();data.monthlySettlementStatuses=[{dealerId:1,settlementMonth:month,paid:true,paidSnapshot:null}];
  assert.equal(paidChanges(data,1,month).originalAmount,null);assert.equal(paidChanges(data,1,month).state,'missing');
  data.monthlySettlementStatuses[0].paidSnapshot=JSON.stringify(captureSettlementSnapshot(data,1,month,'2026-10-06T05:00:00Z'));
  data.installations[0].unitCostSnapshot=70000;const result=paidChanges(data,1,month);
  assert.equal(result.state,'changed');assert.equal(result.differenceFromPayment,-11000);
});
test('duplicate payer numbers and disabled VAN are handled without inventing errors',()=>{
  const data=fixture();data.payerAccounts.push({...data.payerAccounts[0],id:2,payerNumber:'10000-50871'});
  const issues=settlementIssues(data,1,month,month,testEnv()).issues;
  assert.ok(issues.some(x=>x.code==='duplicate_payer'));assert.ok(!issues.some(x=>x.code==='van_data_not_recorded'));
});


test('reused assets bypass registered and manually overridden costs in MCP normalization',()=>{
  const data=fixture();data.installations[0].isFromAsset=true;data.installations[0].unitCostOverridden=true;
  data.installations[0].unitCostSnapshot=80000;data.products[0].directCostAllowed=true;
  data.costs=[{productId:1,condition:'신품',effectiveFrom:'2025-01-01',unitCost:90000}];
  const normalized=normalizeDashboard(data);
  assert.equal(normalized.installations[0].unitCostSnapshot,0);
  assert.equal(normalized.installations[0].unitCostRegistered,true);
  assert.equal(costOrigin(normalized,normalized.installations[0]),'기존 자산 사용 · 원가 제외');
  assert.equal(data.installations[0].unitCostSnapshot,80000);
});

test('MCP reads manual VAN settings and matches the site August combined payout',()=>{
  const data=fixture();data.dealers[0].vanSettlementEnabled=true;Object.assign(data.rules[0],{effectiveFrom:'2026-07-01',vanFixedAmount:100000,vanShareRate:50,vanCombineJulyAugust:true});
  data.vanSettlements=[{id:1,dealerId:1,settlementMonth:'2026-07',vanFee:200000},{id:2,dealerId:1,settlementMonth:'2026-08',vanFee:400000}];
  const result=settlementSummary(data,1,'2026-08','2026-08',testEnv());
  assert.equal(result.totals.vanDealerPayout,350000);
  assert.equal(result.vanPayouts[0].periodStart,'2026-07');
  const explain=explanationRows(data,1,'2026-08','2026-08',testEnv());
  assert.ok(explain.some(row=>row.fields?.['딜러 지급액']===350000));
  assert.equal(normalizeDashboard(data).rules[0].vanFixedAmount,100000);
  data.dealers[0].promotionRevenueEnabled=true;
  Object.assign(data.merchants[0],{installDate:'2026-08-01',promotionRevenue:10000});
  data.installations[0].contractInstallAt='2026-08-01';
  const withPromotion=settlementSummary(data,1,'2026-08','2026-08',testEnv());
  assert.deepEqual(withPromotion.vanPayouts,result.vanPayouts);
  assert.equal(withPromotion.totals.installationCost,40000);
});
