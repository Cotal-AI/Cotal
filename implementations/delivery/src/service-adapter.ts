import { registry, type Extension } from "@cotal-ai/core";
import { deliveryPreset, deliveryService, nativeDeliveryCommand } from "./delivery-service.js";
import { feedbackIntakePreset, feedbackIntakeProcess } from "./feedback-intake-service.js";

/** The process rows and presets of this package's daemons. A command that reads which daemons a
 *  space can have imports this module. The modules that run them load only when one runs.
 *  `@cotal-ai/delivery` holds the same objects and can be imported before this or after it. Whichever loads
 *  second registers only the entries that are not there yet. */
const registered = new Set<Extension>(registry.all());
registry.register(...[feedbackIntakePreset, feedbackIntakeProcess, nativeDeliveryCommand, deliveryPreset, deliveryService].filter((entry) => !registered.has(entry)));
