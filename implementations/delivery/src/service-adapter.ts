import { registry } from "@cotal-ai/core";
import { deliveryPreset, deliveryService, nativeDeliveryCommand } from "./delivery-service.js";
import { feedbackIntakePreset, feedbackIntakeProcess } from "./feedback-intake-service.js";

/** The process rows and presets of this package's daemons. A command that reads which daemons a
 *  space can have imports this module. The modules that run them load only when one runs.
 *  `@cotal-ai/delivery` can be imported after this and registers the rest. */
registry.register(feedbackIntakePreset, feedbackIntakeProcess, nativeDeliveryCommand, deliveryPreset, deliveryService);
