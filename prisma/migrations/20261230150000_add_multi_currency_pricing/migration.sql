-- Non-destructive additive migration for Multi-Currency Membership Pricing
-- Preserves all existing 1, 2, and 3-month membership plans, benefits, subscriptions, and payment records.
-- Backfills existing INR plan prices into membership_plan_prices without generating foreign currency prices.

ALTER TABLE `users`
  ADD COLUMN `preferred_currency` VARCHAR(3) NULL;

CREATE TABLE `supported_currencies` (
  `code` VARCHAR(3) NOT NULL,
  `name` VARCHAR(80) NOT NULL,
  `symbol` VARCHAR(12) NOT NULL,
  `decimal_places` INT NOT NULL DEFAULT 2,
  `country_codes` JSON NULL,
  `is_active` BOOLEAN NOT NULL DEFAULT true,
  `is_default` BOOLEAN NOT NULL DEFAULT false,
  `sort_order` INT NOT NULL DEFAULT 0,
  `created_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  `updated_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),

  INDEX `supported_currencies_is_active_sort_order_idx` (`is_active`, `sort_order`),
  PRIMARY KEY (`code`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

CREATE TABLE `membership_plan_prices` (
  `id` CHAR(36) NOT NULL,
  `plan_id` CHAR(36) NOT NULL,
  `currency_code` VARCHAR(3) NOT NULL,
  `price` DECIMAL(18, 3) NOT NULL,
  `is_active` BOOLEAN NOT NULL DEFAULT true,
  `created_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  `updated_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),

  UNIQUE INDEX `membership_plan_prices_plan_id_currency_code_key` (`plan_id`, `currency_code`),
  INDEX `membership_plan_prices_currency_code_is_active_idx` (`currency_code`, `is_active`),
  PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

ALTER TABLE `membership_plan_prices`
  ADD CONSTRAINT `membership_plan_prices_plan_id_fkey`
    FOREIGN KEY (`plan_id`) REFERENCES `membership_plans`(`id`) ON DELETE CASCADE ON UPDATE CASCADE,
  ADD CONSTRAINT `membership_plan_prices_currency_code_fkey`
    FOREIGN KEY (`currency_code`) REFERENCES `supported_currencies`(`code`) ON DELETE RESTRICT ON UPDATE CASCADE;

-- Seed initial supported currencies (INR default + USD, GBP, EUR, AED, SAR)
INSERT IGNORE INTO `supported_currencies` (`code`, `name`, `symbol`, `decimal_places`, `country_codes`, `is_active`, `is_default`, `sort_order`)
VALUES
  ('INR', 'Indian Rupee', '₹', 2, JSON_ARRAY('IN'), true, true, 1),
  ('USD', 'US Dollar', '$', 2, JSON_ARRAY('US'), true, false, 2),
  ('GBP', 'British Pound', '£', 2, JSON_ARRAY('GB'), true, false, 3),
  ('EUR', 'Euro', '€', 2, JSON_ARRAY('DE', 'FR', 'IE', 'NL', 'IT', 'ES', 'BE', 'AT', 'PT', 'FI'), true, false, 4),
  ('AED', 'UAE Dirham', 'AED', 2, JSON_ARRAY('AE'), true, false, 5),
  ('SAR', 'Saudi Riyal', 'SAR', 2, JSON_ARRAY('SA'), true, false, 6);

-- Backfill ONLY existing INR plan prices into membership_plan_prices (no foreign currency prices generated)
INSERT IGNORE INTO `membership_plan_prices` (`id`, `plan_id`, `currency_code`, `price`, `is_active`)
SELECT UUID(), `id`, 'INR', CAST(`price` AS DECIMAL(18, 3)), `is_active`
FROM `membership_plans`
WHERE COALESCE(NULLIF(UPPER(`currency`), ''), 'INR') = 'INR';
