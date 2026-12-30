-- AlterTable
ALTER TABLE `ChatExchange` ADD COLUMN `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3);

-- 回填存量（迁移前建的问答记录没有时间字段）：优先取该次问答第一个阶段的开始时间，没有阶段记录的退回会话创建时间
UPDATE `ChatExchange` e
SET `createdAt` = COALESCE(
  (SELECT MIN(t.`startedAt`) FROM `TraceStage` t WHERE t.`exchangeId` = e.`id`),
  (SELECT s.`createdAt` FROM `Session` s WHERE s.`id` = e.`sessionId`)
);

-- CreateIndex
CREATE INDEX `ChatExchange_createdAt_idx` ON `ChatExchange`(`createdAt`);
