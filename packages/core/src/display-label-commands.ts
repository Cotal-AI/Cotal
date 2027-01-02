export const TAGS_CAPABILITY = "tags";
export const DISPLAY_LABEL_COMMANDS = Object.freeze({ add: "label-add", remove: "label-remove", set: "label-set", claim: "label-claim", list: "label-list" } as const);
export const DISPLAY_LABEL_LIST_MANY = "label-list-many";
export const DISPLAY_LABEL_PURGE = "label-purge";
export const DISPLAY_LABEL_PURGE_SCOPE = "admin";
export const DISPLAY_LABEL_STATE_UNREADABLE = "The display label state could not be read.";
export const DISPLAY_LABEL_RESTORED_READ_ONLY = "Display labels are read-only in this restored space.";
export const DISPLAY_LABEL_SERVICE_UPDATE = "The auth service does not offer display labels. Update the auth service.";
