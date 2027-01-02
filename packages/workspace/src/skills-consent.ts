import { cloudSwitch } from "./cloud-switch.js";

const skills = cloudSwitch("skills-from-cloud.json");
export const skillsConsentPath = (): string => skills.path();
export const skillsConsent = (): boolean => skills.blockedBy() === undefined;
/** The saved choice that blocks changes: this home's first, then the user's own home. */
export const skillsBlockedBy = (): string | undefined => skills.blockedBy();
export const setSkillsConsent = (allow: boolean): void => skills.set(allow);
