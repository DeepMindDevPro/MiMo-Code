CREATE TABLE `goal` (
	`id` text PRIMARY KEY NOT NULL,
	`session_id` text NOT NULL,
	`actor_id` text NOT NULL,
	`description` text NOT NULL,
	`status` text NOT NULL DEFAULT 'active',
	`rounds_started` integer NOT NULL DEFAULT 0,
	`max_goal_rounds` integer NOT NULL DEFAULT 10,
	`armed` integer NOT NULL DEFAULT 0,
	`revision` integer NOT NULL DEFAULT 0,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	FOREIGN KEY (`session_id`) REFERENCES `session`(`id`) ON UPDATE no action ON DELETE cascade
);--> statement-breakpoint
CREATE INDEX `goal_session_idx` ON `goal` (`session_id`, `actor_id`, `status`);
