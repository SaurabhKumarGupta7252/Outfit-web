# WhatsApp support and settings categories

Deploy the API changes and release the updated Flutter app. No database migration or new environment secret is required for this feature; support configuration uses the existing app_settings table.

In Admin → Settings → Support, enter an active WhatsApp number with its country code, enable “Show WhatsApp in the app”, and save. Common formatting (+, spaces, brackets and dashes) is normalized to digits. An enabled contact requires 8–15 international digits without a leading zero. This validates format, not whether the number is registered with WhatsApp.

The new Profile → Support option reads “Chat on WhatsApp” with “Chat only · Usually replies within 1–2 hours”. It opens an HTTPS wa.me chat link, without attaching identity, images or a prefilled message. No call is initiated and no message is automatically sent. WhatsApp's own interface may still offer calling; chat-only describes the support service.

The option is hidden by default and on unavailable or invalid configuration. Existing email contact remains available. Pull to refresh Profile to fetch configuration again; tapping the chat option also rechecks the configuration before launching. Settings cache propagation to other API processes can take up to 30 seconds. Old app builds continue working but do not show the new option. New app builds against an older backend keep email support and hide WhatsApp.

Settings are grouped into AI providers, Credits & rewards, Support, and App controls. Changing categories only changes visibility: unsaved field values and existing save handlers are retained. Provider keys and routing, credits, ad behavior, version rules and maintenance behavior are unchanged.

Validation: npm test; Flutter tests; targeted Flutter analysis (existing informational lints only). Optional HTTP/database regression test: SUPPORT_TEST_DATABASE_URL=<isolated-migrated-database> node --test tests/support-settings.integration.test.js. Never point test fixtures at production.

Before release, manually verify the settings categories and saving the support number, then check the enabled/disabled option on a device and open a chat to your actual support number. No real WhatsApp message is needed to check the link.
