-- CreateTable
CREATE TABLE `generated_cvs` (
    `id` CHAR(36) NOT NULL,
    `profile_id` CHAR(36) NOT NULL,
    `title` VARCHAR(160) NOT NULL,
    `template_key` ENUM('ATS_CLASSIC', 'ATS_CLINICAL', 'ATS_FRESHER') NOT NULL DEFAULT 'ATS_CLASSIC',
    `target_role` VARCHAR(160) NULL,
    `target_job_id` CHAR(36) NULL,
    `cv_data` JSON NOT NULL,
    `ai_suggestions` JSON NULL,
    `ats_score` INTEGER NULL,
    `job_match_score` INTEGER NULL,
    `ats_report` JSON NULL,
    `last_ai_model` VARCHAR(100) NULL,
    `last_ai_generated_at` DATETIME(3) NULL,
    `ai_generation_locked_at` DATETIME(3) NULL,
    `version` INTEGER NOT NULL DEFAULT 1,
    `created_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `updated_at` DATETIME(3) NOT NULL,

    INDEX `generated_cvs_profile_id_updated_at_idx`(`profile_id`, `updated_at`),
    INDEX `generated_cvs_target_job_id_idx`(`target_job_id`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `ai_cv_usages` (
    `id` CHAR(36) NOT NULL,
    `user_id` CHAR(36) NOT NULL,
    `usage_date` VARCHAR(10) NOT NULL,
    `count` INTEGER NOT NULL DEFAULT 0,
    `last_generated_at` DATETIME(3) NULL,
    `created_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `updated_at` DATETIME(3) NOT NULL,

    INDEX `ai_cv_usages_usage_date_idx`(`usage_date`),
    UNIQUE INDEX `ai_cv_usages_user_id_usage_date_key`(`user_id`, `usage_date`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `ai_cv_global_usages` (
    `usage_date` VARCHAR(10) NOT NULL,
    `count` INTEGER NOT NULL DEFAULT 0,
    `created_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `updated_at` DATETIME(3) NOT NULL,

    PRIMARY KEY (`usage_date`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- AddForeignKey
ALTER TABLE `generated_cvs` ADD CONSTRAINT `generated_cvs_profile_id_fkey` FOREIGN KEY (`profile_id`) REFERENCES `job_seeker_profiles`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `generated_cvs` ADD CONSTRAINT `generated_cvs_target_job_id_fkey` FOREIGN KEY (`target_job_id`) REFERENCES `jobs`(`id`) ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `ai_cv_usages` ADD CONSTRAINT `ai_cv_usages_user_id_fkey` FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;
