/** What the window asks for that changes nothing: the requests that the app itself sorts as that, and what the window asks the app for by
 *  itself at any time. */
import { readFileSync } from "node:fs";

const { reads: READS } = JSON.parse(readFileSync(new URL("../window-stops.json", import.meta.url), "utf8"));
const OWN = ["desktop_presence", "app_update_receipt", "app_update_service_record", "set_update_notice"];
export const isRead = ({ command, ...body }) => command ? OWN.includes(command)
  : READS.some(form => form.op === body.op && Object.entries(body).every(([key, value]) => key in form && (typeof form[key] !== "boolean" || form[key] === value)));
