CREATE TABLE `schedule` (
	`id` text PRIMARY KEY NOT NULL,
	`session_id` text NOT NULL,
	`actor_id` text NOT NULL,
	`kind` text NOT NULL,
	`payload` text NOT NULL,
	`created_at` integer NOT NULL,
	`next_due_at` integer,
	`state` text NOT NULL DEFAULT 'scheduled',
	FOREIGN KEY (`session_id`) REFERENCES `session`(`id`) ON UPDATE no action ON DELETE cascade
);--> statement-breakpoint
CREATE INDEX `schedule_session_idx` ON `schedule` (`session_id`, `actor_id`, `state`);--> statement-breakpoint
CREATE INDEX `schedule_due_idx` ON `schedule` (`next_due_at`, `state`);
