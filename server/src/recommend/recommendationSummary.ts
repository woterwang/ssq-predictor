/** 推荐成绩汇总：只读；每条推荐只采用与当前开奖指纹匹配的核验版本，空样本返回 null 而不是 0。 */
import type { PrizeGrade } from '../backtest/backtestTypes';
import type { SqliteDatabase } from '../db/connection';
import { listRecommendations } from '../db/recommendationRepository';
import { getRecommendationVerification } from './recommendationService';
import { ORDINARY_REPLAY_DEFINITION_VERSION, ORDINARY_REPLAY_LIMITATIONS } from './ordinaryPrizeReplay';

const GRADES: readonly PrizeGrade[] = [1, 2, 3, 4, 5, 6, 'fortune', 'none'];
/** 公告缺失时采用固定奖金；一、二等奖为浮动奖金，无公告无法定价。 */
const FIXED_PRIZE_YUAN: Partial<Record<PrizeGrade, number>> = { 3: 3000, 4: 200, 5: 10, 6: 5, fortune: 5, none: 0 };

function ticketPrizeYuan(prizeYuan: number | null, grade: PrizeGrade, amounts: Partial<Record<PrizeGrade, number>> | undefined): number | undefined {
  return prizeYuan ?? amounts?.[grade] ?? FIXED_PRIZE_YUAN[grade];
}

export interface RecommendationPerformanceSummary {
  definitionVersion: 'recommendation-summary-v1';
  recommendationCount: number;
  /** 已核验 / 目标开奖未入库 / 开奖已入库但当前指纹尚无核验（含修正后待重核与未通过核验条件）。 */
  issues: { verified: number; awaitingDraw: number; awaitingVerification: number };
  tickets: {
    verifiedTicketCount: number;
    totalRedHits: number;
    averageRedHits: number | null;
    blueHitCount: number;
    blueHitRate: number | null;
    /** 下标为红球命中数0–6。 */
    redHitDistribution: number[];
    prizeCounts: Record<string, number>;
  };
  /** 单注随机理论值：红球期望命中 6×6/33，蓝球命中率 1/16。 */
  theoretical: { averageRedHits: number; blueHitRate: number };
  /** 全部已核验期的成本与公告税前奖金；unpricedTicketCount 为浮动奖金未公布而未计入金额的注数。 */
  payout: { accountedIssueCount: number; unpricedTicketCount: number;
    accountedCostYuan: number; announcedPrizeReplayYuan: number; formalRoi: null };
  /** 与严格payout并列的描述性常规公告回放，不能相加或作为完整收益。 */
  ordinaryReplay: {
    definitionVersion: typeof ORDINARY_REPLAY_DEFINITION_VERSION;
    accountedIssueCount: number; withheldIssueCount: number;
    accountedCostYuan: number; announcedPrizeReplayYuan: number;
    activityWarningIssueCount: number;
    withheldIssues: Array<{ issue: string; reasons: string[] }>;
    limitations: string[];
  };
  limitations: string[];
}

export function summarizeRecommendationPerformance(database: SqliteDatabase): RecommendationPerformanceSummary {
  // 延迟读事务保证一次快照，不写库。
  return database.transaction(() => {
    const issues = { verified: 0, awaitingDraw: 0, awaitingVerification: 0 };
    const redHitDistribution = [0, 0, 0, 0, 0, 0, 0];
    const prizeCounts: Record<string, number> = Object.fromEntries(GRADES.map(grade => [String(grade), 0]));
    const payout = { accountedIssueCount: 0, withheldIssueCount: 0, accountedCostYuan: 0, announcedPrizeReplayYuan: 0 };
    const ordinaryReplay: RecommendationPerformanceSummary['ordinaryReplay'] = {
      definitionVersion: ORDINARY_REPLAY_DEFINITION_VERSION,
      accountedIssueCount: 0, withheldIssueCount: 0, accountedCostYuan: 0, announcedPrizeReplayYuan: 0,
      activityWarningIssueCount: 0, withheldIssues: [], limitations: [...ORDINARY_REPLAY_LIMITATIONS],
    };
    let ticketCount = 0, totalRedHits = 0, blueHitCount = 0;
    const records = listRecommendations(database);
    for (const record of records) {
      const view = getRecommendationVerification(database, record.id)!;
      if (view.latest === null) {
        const hasDraw = database.prepare('SELECT 1 FROM draws WHERE issue = ?').get(record.targetIssue) !== undefined;
        if (hasDraw) issues.awaitingVerification++;
        else issues.awaitingDraw++;
        continue;
      }
      issues.verified++;
      const result = view.latest.result;
      for (const outcome of result.outcomes) {
        ticketCount++;
        totalRedHits += outcome.redHits;
        if (outcome.blueHit) blueHitCount++;
        redHitDistribution[outcome.redHits]++;
        prizeCounts[String(outcome.grade)]++;
        const prize = ticketPrizeYuan(outcome.prizeYuan, outcome.grade, result.payoutAudit.amounts);
        if (prize === undefined) payout.unpricedTicketCount++;
        else payout.announcedPrizeReplayYuan += prize;
      }
      if (result.payoutAudit.eligible && result.announcedPrizeReplayYuan !== null) {
        payout.accountedIssueCount++;
        payout.accountedCostYuan += result.costYuan;
        payout.announcedPrizeReplayYuan += result.announcedPrizeReplayYuan;
      } else {
        payout.withheldIssueCount++;
      }
      const ordinary = view.ordinaryReplay;
      if (ordinary?.hasUnverifiedActivity) ordinaryReplay.activityWarningIssueCount++;
      if (ordinary?.eligible && ordinary.announcedPrizeReplayYuan !== null) {
        ordinaryReplay.accountedIssueCount++;
        ordinaryReplay.accountedCostYuan += ordinary.costYuan;
        ordinaryReplay.announcedPrizeReplayYuan += ordinary.announcedPrizeReplayYuan;
      } else {
        ordinaryReplay.withheldIssueCount++;
        ordinaryReplay.withheldIssues.push({ issue: record.targetIssue,
          reasons: ordinary?.withheldReasons ?? ['当前常规金额回放不可用'] });
      }
    }
    return {
      definitionVersion: 'recommendation-summary-v1' as const,
      recommendationCount: records.length,
      issues,
      tickets: { verifiedTicketCount: ticketCount, totalRedHits,
        averageRedHits: ticketCount === 0 ? null : totalRedHits / ticketCount,
        blueHitCount, blueHitRate: ticketCount === 0 ? null : blueHitCount / ticketCount,
        redHitDistribution, prizeCounts },
      theoretical: { averageRedHits: 36 / 33, blueHitRate: 1 / 16 },
      payout: { ...payout, formalRoi: null },
      ordinaryReplay,
      limitations: ['M0为均匀随机基线，样本内偏离理论值属随机波动，不代表预测能力',
        '公告奖金仅税前回放，未模拟奖池稀释、税收及实际兑奖；正式ROI不提供',
        '开奖修正后需重新核验，期间该期计入待核验而非沿用旧结果'],
    };
  })();
}
