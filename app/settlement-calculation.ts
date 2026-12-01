import { vanSettlementBreakdown } from "./van-settlement";
import { installationCostUnit } from "./asset-lifecycle";
import type { DashboardData } from "./types";
import { monthsBetween, payerActiveInMonth } from "./types";
import { installmentPendingBreakdown, installmentRevenue as eligibleInstallmentRevenue, installmentSettledRevenueForPeriod } from "./installment-settlement";
import { penaltySummary } from "./salesforce-settlement";
import { cmsFirstBillingMonth, isCmsPayer } from "./payer-reconciliation";

/** One calculation for the screen and server-side payment snapshots. */
export function createSettlementCalculator(data: DashboardData, dealerId: number) {
    const dealerMerchants = data.merchants.filter(
      (merchant) => merchant.dealerId === dealerId,
    );
    const merchantIds = new Set(dealerMerchants.map((merchant) => merchant.id));
    const payers = data.payerAccounts.filter((payer) =>
      merchantIds.has(payer.merchantId),
    );
    const billingPayers = payers.filter(
      (payer) => payer.billingType !== "installment",
    );
    const payerById = new Map(payers.map((payer) => [payer.id, payer]));
    const productById = new Map(
      data.products.map((product) => [product.id, product]),
    );
    const selectedDealer = data.dealers.find((dealer) => dealer.id === dealerId);
    const settlementVatEnabled = selectedDealer?.settlementVatEnabled !== false;
    const usesFlatCommission =
      selectedDealer?.flatCommissionEnabled === true;
    const usesVanSettlement = selectedDealer?.vanSettlementEnabled !== false;
    const promotionsByMonth = new Map<string, { merchantId: number; amount: number }[]>();
    if (selectedDealer?.promotionRevenueEnabled) {
      for (const merchant of dealerMerchants) {
        const month = merchant.installDate.slice(0, 7);
        const amount = merchant.promotionRevenue ?? 0;
        if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month) || amount <= 0) continue;
        const entries = promotionsByMonth.get(month) ?? [];
        entries.push({ merchantId: merchant.id, amount });
        promotionsByMonth.set(month, entries);
      }
    }
    const ruleFor = (date: string) =>
      data.rules
        .filter(
          (rule) =>
            rule.dealerId === dealerId &&
            rule.effectiveFrom.slice(0, 7) <= date.slice(0, 7),
        )
        .sort((a, b) => b.effectiveFrom.localeCompare(a.effectiveFrom) || b.id - a.id)[0];
    const rentalAmountFor = (
      installation: DashboardData["installations"][number],
      fallbackMonth: string,
    ) => {
      if (installation.salesAmount > 0) return installation.salesAmount;
      const installMonth =
        (installation.contractInstallAt || fallbackMonth).slice(0, 7) ||
        fallbackMonth;
      const payer = billingPayers.find(
        (item) =>
          item.merchantId === installation.merchantId &&
            (payerActiveInMonth(item, installMonth) ||
              (isCmsPayer(item.label) && payerActiveInMonth(item, cmsFirstBillingMonth(installMonth)))),
      );
      return payer ? payer.monthlyCharge : 0;
    };
    const commissionRuleFor = (
      installation: DashboardData["installations"][number],
      fallbackMonth: string,
    ) => {
      const installedAt = (installation.contractInstallAt || fallbackMonth).slice(
        0,
        10,
      );
      const rentalAmount = rentalAmountFor(installation, fallbackMonth);
      const productCategory = productById.get(installation.productId)?.category;
      return data.dealerCommissionRules
        .filter(
          (rule) =>
            rule.dealerId === dealerId &&
            (rule.targetType === "product"
              ? rule.productId === installation.productId
              : rule.productCategory === productCategory) &&
            rule.condition === installation.condition &&
            rule.rentalAmount === rentalAmount &&
            rule.contractTermMonths === installation.contractTermMonths &&
            rule.effectiveFrom <= installedAt,
        )
        .sort(
          (a, b) =>
            Number(b.targetType === "product") - Number(a.targetType === "product") ||
            b.effectiveFrom.localeCompare(a.effectiveFrom),
        )[0];
    };
    const metricsFor = (start: string, end: string) => {
      const months = monthsBetween(start, end);
      const rangePayments = data.payments.filter(
        (payment) =>
          merchantIds.has(payment.merchantId) &&
          payment.paymentDate.slice(0, 7) >= start &&
          payment.paymentDate.slice(0, 7) <= end,
      );
      const billingRangePayments = data.payments.filter(
        (payment) =>
          merchantIds.has(payment.merchantId) &&
          payment.billingMonth >= start &&
          payment.billingMonth <= end,
      );
      const settlementPayments = rangePayments.filter(
        (payment) =>
          payerById.get(payment.payerAccountId)?.billingType !== "installment",
      );
      const billingSettlementPayments = billingRangePayments.filter(
        (payment) =>
          payerById.get(payment.payerAccountId)?.billingType !== "installment",
      );
      const rangeInstallations = data.installations.filter((item) => {
        const installMonth = (item.contractInstallAt || "").slice(0, 7);
        return (
          merchantIds.has(item.merchantId) &&
          installMonth >= start &&
          installMonth <= end
        );
      });
      const rangeAdvances = data.advancePayments.filter(
        (item) =>
          item.dealerId === dealerId &&
          item.settlementMonth >= start &&
          item.settlementMonth <= end,
      );
      const rangeVanSettlements = usesVanSettlement
        ? data.vanSettlements.filter(
            (item) =>
              item.dealerId === dealerId &&
              item.settlementMonth >= start &&
              item.settlementMonth <= end,
          )
        : [];
      const expected = billingPayers.reduce(
        (sum, payer) =>
          sum +
          months.filter((monthValue) => payerActiveInMonth(payer, monthValue))
            .length *
            payer.monthlyCharge,
        0,
      );
      const paid = settlementPayments.reduce(
        (sum, payment) => sum + payment.supplyAmount,
        0,
      );
      const vat = settlementPayments.reduce(
        (sum, payment) => sum + payment.vatAmount,
        0,
      );
      const billedPaid = billingSettlementPayments.reduce(
        (sum, payment) => sum + payment.supplyAmount,
        0,
      );
      const paymentRevenue = paid;
      const cost = rangeInstallations.reduce(
        (sum, item) => sum + item.quantity * installationCostUnit(item),
        0,
      );
      const installmentRevenue = rangeInstallations
        .filter((item) => item.transactionClassification === "할부구매")
        .reduce((sum, item) => sum + eligibleInstallmentRevenue(item), 0);
      const settledCarryoverRevenue = data.installations
        .filter(
          (item) =>
            merchantIds.has(item.merchantId) &&
            item.transactionClassification === "할부구매",
        )
        .reduce(
          (sum, item) =>
            sum + installmentSettledRevenueForPeriod(item, start, end),
          0,
        );
      const totalInstallmentRevenue = installmentRevenue + settledCarryoverRevenue;
      const installmentPendingSummary = installmentPendingBreakdown(
        rangeInstallations.filter(
          (item) => item.transactionClassification === "할부구매",
        ),
      );
      const purchaseRevenue = rangeInstallations
        .filter((item) => item.transactionClassification === "구매")
        .reduce((sum, item) => sum + item.salesAmount * item.quantity, 0);
      const vanFeeRevenue = rangeVanSettlements.reduce(
        (sum, item) => sum + item.vanFee,
        0,
      );
      const promotionSettlements = months.flatMap((month) => {
        const entries = promotionsByMonth.get(month);
        if (!entries) return [];
        const amount = entries.reduce((sum, entry) => sum + entry.amount, 0);
        const vanFee = rangeVanSettlements
          .filter((row) => row.settlementMonth === month)
          .reduce((sum, row) => sum + row.vanFee, 0);
        const productCost = rangeInstallations
          .filter((row) => row.contractInstallAt?.slice(0, 7) === month)
          .reduce((sum, row) => sum + row.quantity * installationCostUnit(row), 0);
        const rate = ruleFor(month)?.profitShareRate ?? 0;
        const dealerProductCost = Math.round(productCost * rate / 100);
        const vanPayout = Math.round(vanFee * rate / 100);
        const settlement = Math.round((vanFee - (productCost - amount)) * rate / 100);
        return [{ month, entries, amount, vanFee, productCost, rate, dealerProductCost, vanPayout, settlement }];
      });
      const promotionRevenue = promotionSettlements.reduce((sum, row) => sum + row.amount, 0);
      const promotionByMonth = new Map(promotionSettlements.map((row) => [row.month, row]));
      const penalty = penaltySummary(data.cancellationPenalties.filter(row => merchantIds.has(row.merchantId) && row.dealerId === dealerId), selectedDealer?.penaltySettlementEnabled === true, start, end);
      const revenue =
        paymentRevenue + purchaseRevenue + totalInstallmentRevenue + vanFeeRevenue + penalty.revenue + promotionRevenue;
      const dealerCost = rangeInstallations.reduce((sum, item) => {
        if (promotionByMonth.has(item.contractInstallAt?.slice(0, 7) ?? "")) return sum;
        if (usesFlatCommission)
          return item.transactionClassification === "구매"
            ? sum + item.quantity * installationCostUnit(item)
            : sum;
        const rule = ruleFor(
          item.contractInstallAt || end,
        );
        return (
          sum +
          Math.round(
            (item.quantity *
              installationCostUnit(item) *
              (rule?.costShareRate ?? 0)) /
              100,
          )
        );
      }, promotionSettlements.reduce((sum, row) => sum + row.dealerProductCost, 0));
      const flatCommissionRevenue = usesFlatCommission
        ? rangeInstallations
            .filter(
              (item) =>
                !["구매", "할부구매", "무상"].includes(
                  item.transactionClassification ?? "",
                ),
            )
            .reduce((sum, item) => {
              const rule = commissionRuleFor(item, end);
              return sum + (rule?.commissionAmount ?? 0) * item.quantity;
            }, 0)
        : 0;
      const dealerProfitFromPayments = usesFlatCommission
        ? flatCommissionRevenue
        : settlementPayments.reduce(
            (sum, payment) =>
              sum +
              Math.round(
                  (payment.supplyAmount *
                  (ruleFor(payment.paymentDate)?.profitShareRate ?? 0)) /
                  100,
              ),
            0,
          );
      const dealerProfitFromInstallments = rangeInstallations
        .filter((item) => item.transactionClassification === "할부구매")
        .reduce((sum, item) => {
          if (usesFlatCommission) return sum;
          return (
            sum +
              Math.round(
                ((eligibleInstallmentRevenue(item) + installmentSettledRevenueForPeriod(item, start, end)) *
                  (ruleFor(item.contractInstallAt || end)
                    ?.profitShareRate ?? 0)) /
                  100,
              )
          );
        }, 0);
      const dealerProfitFromSettledCarryover = data.installations
        .filter(
          (item) =>
            merchantIds.has(item.merchantId) &&
            item.transactionClassification === "할부구매" &&
            !rangeInstallations.some((candidate) => candidate.id === item.id),
        )
        .reduce((sum, item) => {
          const revenue = installmentSettledRevenueForPeriod(item, start, end);
          return sum + Math.round((revenue * (ruleFor(item.contractInstallAt || end)?.profitShareRate ?? 0)) / 100);
        }, 0);
      const dealerProfitFromPurchases = rangeInstallations
        .filter((item) => item.transactionClassification === "구매")
        .reduce((sum, item) => {
          if (usesFlatCommission) return sum;
          return (
            sum +
            Math.round(
              ((item.salesAmount * item.quantity) *
                (ruleFor(item.contractInstallAt || end)
                  ?.profitShareRate ?? 0)) /
                100,
            )
          );
        }, 0);
      const vanPayouts = vanSettlementBreakdown(months,
        data.vanSettlements.filter(row => row.dealerId === dealerId),
        ruleFor, usesVanSettlement, usesFlatCommission,
        promotionsByMonth.has("2026-07") || promotionsByMonth.has("2026-08"),
      ).filter((row) => !promotionByMonth.has(row.month));
      const dealerProfitFromVanFees = vanPayouts.reduce((sum, row) => sum + row.payout, 0)
        + promotionSettlements.reduce((sum, row) => sum + row.vanPayout, 0);
      const vanFixedAfterVat = vanPayouts.reduce((sum, row) => sum + row.fixedAfterVat, 0);
      const dealerProfitFromPromotionRevenue = promotionSettlements.reduce(
        (sum, row) => sum + row.settlement - row.vanPayout + row.dealerProductCost,
        0,
      );
      const dealerProfit =
        dealerProfitFromPayments +
        dealerProfitFromPurchases +
        dealerProfitFromInstallments +
        dealerProfitFromSettledCarryover +
        dealerProfitFromVanFees - vanFixedAfterVat + penalty.dealerProfit + dealerProfitFromPromotionRevenue;
      const advance = rangeAdvances.reduce((sum, item) => sum + item.amount, 0);
      const settlementSupply = dealerProfit - dealerCost;
      const settlementVat = settlementVatEnabled ? Math.round(settlementSupply * 0.1) : 0;
      const settlementWithVat = settlementSupply + settlementVat;
      const finalSettlement = settlementWithVat + vanFixedAfterVat - advance;
      return {
        months,
        rangePenalties: penalty.rows,
        penaltyRevenue: penalty.revenue,
        penaltyDealerProfit: penalty.dealerProfit,
        rangePayments: settlementPayments,
        billingRangePayments: billingSettlementPayments,
        rangeInstallations,
        rangeAdvances,
        rangeVanSettlements,
        usesVanSettlement,
        expected,
        paid,
        billedPaid,
        vat,
        cost,
        paymentRevenue,
        purchaseRevenue,
        installmentRevenue: totalInstallmentRevenue,
        settledCarryoverRevenue,
        installmentPending: installmentPendingSummary,
        vanFeeRevenue,
        vanPayouts,
        dealerProfitFromVanFees,
        vanFixedAfterVat,
        promotionRevenue,
        promotionSettlements,
        dealerProfitFromPromotionRevenue,
        flatCommissionRevenue,
        revenue,
        dealerCost,
        dealerProfit,
        advance,
        settlementSupply,
        settlementVatEnabled,
        settlementVat,
        settlementWithVat,
        finalSettlement,
      };
    };
    return { dealerMerchants, merchantIds, billingPayers, selectedDealer, usesVanSettlement, ruleFor, commissionRuleFor, metricsFor };
}

