ALTER TABLE `inbox` ADD COLUMN `target` TEXT NOT NULL DEFAULT 'next-step';--> statement-breakpoint
ALTER TABLE `inbox` ADD COLUMN `message_id` TEXT NOT NULL DEFAULT '';--> statement-breakpoint
ALTER TABLE `inbox` ADD COLUMN `claimed_at` INTEGER;--> statement-breakpoint
DROP INDEX IF EXISTS `inbox_receiver_idx`;--> statement-breakpoint
CREATE INDEX `inbox_receiver_idx` ON `inbox` (`receiver_session_id`, `receiver_actor_id`, `target`, `id`);--> statement-breakpoint
CREATE INDEX `inbox_message_id_idx` ON `inbox` (`message_id`);
