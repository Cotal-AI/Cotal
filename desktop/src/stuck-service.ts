/** The reason released 0.203.x background services give while a newer version is installed and they cannot switch to it by
 *  themselves. The app matches it exactly; desktop/test/stuck-service-text.test.ts keeps it equal to the service's own sentence. */
export const STUCK_SERVICE_REASON = "no verified native launch marker; automatic activation is unavailable; use the installed CLI to restart this daemon";
