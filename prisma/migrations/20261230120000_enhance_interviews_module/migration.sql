-- Non-destructive additive migration for Interview Scheduling & Management enhancement
-- Preserves all existing interview rows and defaults existing records to Round 1 / PENDING response.

ALTER TABLE `interviews`
  MODIFY COLUMN `mode` ENUM('ONLINE', 'IN_PERSON', 'TELEPHONE') NOT NULL,
  ADD COLUMN `round_number` INT NOT NULL DEFAULT 1,
  ADD COLUMN `round_name` VARCHAR(120) NULL,
  ADD COLUMN `interviewer_name` VARCHAR(150) NULL,
  ADD COLUMN `interviewer_role` VARCHAR(150) NULL,
  ADD COLUMN `contact_phone` VARCHAR(30) NULL,
  ADD COLUMN `candidate_response` ENUM('PENDING', 'ACCEPTED', 'DECLINED', 'RESCHEDULE_REQUESTED') NOT NULL DEFAULT 'PENDING',
  ADD COLUMN `candidate_response_note` TEXT NULL,
  ADD COLUMN `requested_reschedule_at` DATETIME(3) NULL,
  ADD COLUMN `employer_feedback` TEXT NULL,
  ADD COLUMN `outcome` ENUM('PROCEED', 'HOLD', 'REJECT', 'SELECT') NULL,
  ADD COLUMN `reminder_sent_at` DATETIME(3) NULL,
  ADD COLUMN `reminder_24h_sent_at` DATETIME(3) NULL,
  ADD COLUMN `reminder_30m_sent_at` DATETIME(3) NULL;

CREATE INDEX `interviews_application_id_round_number_idx` ON `interviews`(`application_id`, `round_number`);
