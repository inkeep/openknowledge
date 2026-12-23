CREATE TABLE `folder_custody` (
	`workspace_id` text NOT NULL,
	`name_fold` text NOT NULL,
	`rel_path` text NOT NULL,
	`folder_id` text,
	PRIMARY KEY(`workspace_id`, `name_fold`)
);
--> statement-breakpoint
ALTER TABLE `binding_safety` ADD `folder_baseline_owed` integer DEFAULT 0 NOT NULL;--> statement-breakpoint
UPDATE `binding_safety` SET `folder_baseline_owed` = 1;