import { won } from "./types";

export function InstallationCostBreakdown({ cost, promotionRevenue, costLabel = "설치 원가" }: {
  cost: number;
  promotionRevenue: number;
  costLabel?: string;
}) {
  return (
    <dl className="mt-1 text-xs text-slate-500">
      <div className="flex flex-wrap justify-between gap-x-[3px]">
        <dt>{costLabel}</dt>
        <dd className="font-medium tabular-nums text-slate-600">{won(cost)}</dd>
      </div>
      <div className="flex flex-wrap justify-between gap-x-[3px]">
        <dt>프로모션 수익</dt>
        <dd className="font-medium tabular-nums text-slate-600">{won(promotionRevenue)}</dd>
      </div>
    </dl>
  );
}
