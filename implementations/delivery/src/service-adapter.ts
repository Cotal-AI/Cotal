import { registry } from "@cotal-ai/core";
import { deliveryPreset, deliveryService, nativeDeliveryCommand } from "./delivery-service.js";
import { feedbackIntakePreset, feedbackIntakeProcess } from "./feedback-intake-service.js";

/** The process rows and presets of this package's daemons. A command that reads which daemons a
 *  space can have imports this module, and no daemon loads with it. */
registry.register(feedbackIntakePreset, feedbackIntakeProcess, nativeDeliveryCommand, deliveryPreset, deliveryService);
