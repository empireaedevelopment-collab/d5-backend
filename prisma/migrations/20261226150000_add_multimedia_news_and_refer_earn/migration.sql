-- Additive migration for Task 1 (Multimedia Healthcare News) and Task 3 (Refer & Earn)
-- Safe for existing rows: preserves all existing news articles, cover images, subscriptions, and users.

ALTER TABLE `news_articles`
  ADD COLUMN `media_type` VARCHAR(20) NOT NULL DEFAULT 'IMAGE',
  ADD COLUMN `media_items` JSON NULL,
  ADD COLUMN `video_url` TEXT NULL,
  ADD COLUMN `video_thumbnail_url` TEXT NULL,
  ADD COLUMN `video_duration_seconds` INT NULL;

CREATE TABLE `referral_codes` (
  `id` CHAR(36) NOT NULL,
  `user_id` CHAR(36) NOT NULL,
  `code` VARCHAR(32) NOT NULL,
  `is_active` BOOLEAN NOT NULL DEFAULT true,
  `created_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  `updated_at` DATETIME(3) NOT NULL,

  UNIQUE INDEX `referral_codes_user_id_key`(`user_id`),
  UNIQUE INDEX `referral_codes_code_key`(`code`),
  INDEX `referral_codes_code_idx`(`code`),
  PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

CREATE TABLE `referral_rules` (
  `id` CHAR(36) NOT NULL,
  `is_program_active` BOOLEAN NOT NULL DEFAULT false,
  `combination` VARCHAR(50) NOT NULL,
  `is_enabled` BOOLEAN NOT NULL DEFAULT false,
  `eligible_plan_codes` JSON NULL,
  `reward_type` VARCHAR(40) NOT NULL DEFAULT 'PLATFORM_CREDITS',
  `reward_value` DECIMAL(10, 2) NOT NULL DEFAULT 0.00,
  `referred_bonus_type` VARCHAR(40) NULL,
  `referred_bonus_value` DECIMAL(10, 2) NOT NULL DEFAULT 0.00,
  `approval_mode` VARCHAR(20) NOT NULL DEFAULT 'MANUAL',
  `reward_expiry_days` INT NULL,
  `reverse_on_refund` BOOLEAN NOT NULL DEFAULT true,
  `cashback_enabled` BOOLEAN NOT NULL DEFAULT false,
  `created_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  `updated_at` DATETIME(3) NOT NULL,

  UNIQUE INDEX `referral_rules_combination_key`(`combination`),
  PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

CREATE TABLE `referrals` (
  `id` CHAR(36) NOT NULL,
  `referral_code_id` CHAR(36) NOT NULL,
  `referrer_user_id` CHAR(36) NOT NULL,
  `referred_user_id` CHAR(36) NOT NULL,
  `combination` VARCHAR(50) NOT NULL,
  `status` VARCHAR(30) NOT NULL DEFAULT 'REGISTERED',
  `purchase_status` VARCHAR(30) NOT NULL DEFAULT 'NONE',
  `employer_verified` BOOLEAN NOT NULL DEFAULT false,
  `qualifying_subscription_id` CHAR(36) NULL,
  `qualifying_payment_id` CHAR(36) NULL,
  `eligible_at` DATETIME(3) NULL,
  `rejection_reason` TEXT NULL,
  `created_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  `updated_at` DATETIME(3) NOT NULL,

  UNIQUE INDEX `referrals_referred_user_id_key`(`referred_user_id`),
  INDEX `referrals_referrer_user_id_status_idx`(`referrer_user_id`, `status`),
  INDEX `referrals_combination_status_idx`(`combination`, `status`),
  PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

CREATE TABLE `referral_rewards` (
  `id` CHAR(36) NOT NULL,
  `referral_id` CHAR(36) NOT NULL,
  `beneficiary_user_id` CHAR(36) NOT NULL,
  `reward_type` VARCHAR(40) NOT NULL,
  `reward_value` DECIMAL(10, 2) NOT NULL,
  `remaining_value` DECIMAL(10, 2) NOT NULL,
  `status` VARCHAR(30) NOT NULL DEFAULT 'PENDING',
  `approved_by_admin_id` CHAR(36) NULL,
  `approved_at` DATETIME(3) NULL,
  `redeemed_at` DATETIME(3) NULL,
  `expires_at` DATETIME(3) NULL,
  `reversal_reason` TEXT NULL,
  `idempotency_key` VARCHAR(128) NULL,
  `created_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  `updated_at` DATETIME(3) NOT NULL,

  UNIQUE INDEX `referral_rewards_referral_id_key`(`referral_id`),
  UNIQUE INDEX `referral_rewards_idempotency_key_key`(`idempotency_key`),
  INDEX `referral_rewards_beneficiary_user_id_status_idx`(`beneficiary_user_id`, `status`),
  INDEX `referral_rewards_status_created_at_idx`(`status`, `created_at`),
  PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

CREATE TABLE `referral_transactions` (
  `id` CHAR(36) NOT NULL,
  `reward_id` CHAR(36) NOT NULL,
  `user_id` CHAR(36) NOT NULL,
  `type` VARCHAR(30) NOT NULL,
  `reward_type` VARCHAR(40) NOT NULL,
  `amount` DECIMAL(10, 2) NOT NULL,
  `description` VARCHAR(255) NOT NULL,
  `metadata` JSON NULL,
  `idempotency_key` VARCHAR(128) NULL,
  `created_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),

  UNIQUE INDEX `referral_transactions_idempotency_key_key`(`idempotency_key`),
  INDEX `referral_transactions_user_id_created_at_idx`(`user_id`, `created_at`),
  INDEX `referral_transactions_reward_id_idx`(`reward_id`),
  PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

ALTER TABLE `referral_codes`
  ADD CONSTRAINT `referral_codes_user_id_fkey` FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE `referrals`
  ADD CONSTRAINT `referrals_referral_code_id_fkey` FOREIGN KEY (`referral_code_id`) REFERENCES `referral_codes`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE,
  ADD CONSTRAINT `referrals_referrer_user_id_fkey` FOREIGN KEY (`referrer_user_id`) REFERENCES `users`(`id`) ON DELETE CASCADE ON UPDATE CASCADE,
  ADD CONSTRAINT `referrals_referred_user_id_fkey` FOREIGN KEY (`referred_user_id`) REFERENCES `users`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE `referral_rewards`
  ADD CONSTRAINT `referral_rewards_referral_id_fkey` FOREIGN KEY (`referral_id`) REFERENCES `referrals`(`id`) ON DELETE CASCADE ON UPDATE CASCADE,
  ADD CONSTRAINT `referral_rewards_beneficiary_user_id_fkey` FOREIGN KEY (`beneficiary_user_id`) REFERENCES `users`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE `referral_transactions`
  ADD CONSTRAINT `referral_transactions_reward_id_fkey` FOREIGN KEY (`reward_id`) REFERENCES `referral_rewards`(`id`) ON DELETE CASCADE ON UPDATE CASCADE,
  ADD CONSTRAINT `referral_transactions_user_id_fkey` FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

