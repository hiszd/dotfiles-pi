/** Tool names for the Service Desk extension. Kept in a module with no pi imports so tests can use them. */

export const SD_READ_TOOL = "sd_read";

/** Every write tool. Each one confirms with the user before it sends anything. */
export const SD_WRITE_TOOLS = [
	"sd_add_comment",
	"sd_create_incident",
	"sd_update_incident_fields",
	"sd_assign_incident",
] as const;

export const SD_TOOLS: readonly string[] = [SD_READ_TOOL, ...SD_WRITE_TOOLS];
