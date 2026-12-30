# FYWY website intake

Netlify hosts `fywycable.com`. Its website checkout proxies application and contact POST requests to `intake.fywycable.com` through `_redirects`. A path-limited Cloudflare Tunnel sends both forms and the Fygaro webhook to the NAS Nginx service, which forwards those requests to the SPCL API. Staff work applications under **Applications → Website** and read contact submissions under **Operations → Messages**. Admin and Head Office can open the messages page.

Both Fygaro payment links send successful payments to `POST https://intake.fywycable.com/api/website/fygaro`. The API checks the webhook signature, then matches the signed payment's `reference` and installation amount against the application. The JMD minimums come from the package catalog: J$4,500 for Cable Only, J$7,000 for Internet Only, and J$11,000 for Cable + Internet. Payment events can arrive before or after the application. Missing, already-used, and underpaid references display **Invalid ref number**. Staff can correct a pending reference or decline it. Dispatch and activation unlock after verification.

## Operations

- Keep migration `088_add_website_intake.sql` applied. Set `FYGARO_WEBHOOK_KEY_ID` and `FYGARO_WEBHOOK_SECRET` in the NAS `.env.production` to match the default payment webhook credential in Fygaro. Recreate the API container after a rotation. Set `EMAILVALIDATION_API_KEY` to enable mailbox verification.
- Start the NAS proxy with `docker compose -f docker-compose.prod.yml --env-file .env.production --profile website up -d --no-deps website`. The public tunnel route must point to `http://website:8080` and match only `^/api/website/(applications|contact|fygaro)$`. The main website and its DNS continue to use Netlify.
- A public unsigned webhook request should return HTTP 401. A signed empty webhook should return HTTP 400 and create no payment record. Empty requests to both Netlify form routes should return the corresponding NAS form validation error.
- The configured USD equivalents are US$28.54 for Cable Only, US$44.39 for Internet Only, and US$69.76 for Cable + Internet. These were rounded up to a cent using the Bank of Jamaica weighted average buying rate of J$157.6992 per US$1. If the business updates the conversion, update the website and `FYGARO_CABLE_FEE_USD`, `FYGARO_INTERNET_FEE_USD`, and `FYGARO_COMBO_FEE_USD` together.
- Payments made before the new hook was configured need a trusted record from Fygaro, such as a signed delivery or an audited merchant-dashboard reconciliation before their references can be verified. Historical contact submissions can be imported with `database/scripts/import_airtable_messages.py`. The importer reads the six-column Airtable TSV, interprets dates in Jamaica time, and skips exact duplicates. Staff can filter the inbox by New, Replied, Follow up, Done, or Spam.

[Fygaro payment-button hook documentation](https://help.fygaro.com/en-us/article/payment-button-hook-1wkui1k/) · [Netlify proxy documentation](https://docs.netlify.com/manage/routing/redirects/rewrites-proxies/)

## AI reply assistant

Apply migrations `092_add_website_message_ai.sql` and `093_add_website_message_history_dates.sql`. Set `WEBSITE_MESSAGE_AI_OLLAMA_URL` to the private Ollama address reachable by the API. Set `WEBSITE_MESSAGE_AI_MODEL` if the Ollama host uses a model other than `qwen3:8b`. Rebuild and restart the API. The message dialog shows an availability notice if the Ollama URL is missing.

Apply `094_add_website_message_ai_queue.sql` for live routing and account lookups. Qwen handles routine questions and classifies New website messages oldest first. Serious service cases move to a separate queue using `WEBSITE_MESSAGE_AI_SERVICE_MODEL` (default `inkling-cs:latest`). Each queue runs one job at a time. Both models share the configured Ollama server. Cases needing unavailable account or live outage data remain for staff review.

Opening a New or Follow up message also queues it if it has not been handled. The dialog suggests accounts by the sender’s first and last name. Email can narrow duplicate names, and the submitted phone number is used when more than one account has the same name. Staff confirm the verified account before the assistant can read its posted balance, recorded service status, recent payments, receipt status, and service tickets. Removing the link clears the provisional AI conversation for the previous account. Emails sent from the dialog stay in the history.

Apply `095_add_website_reply_subject.sql` to store the subject of each email. When a reply address is present, staff can copy Jolyne’s subject and draft into the existing email editor, edit them, and send from there. Subjects appear in the conversation history.

The conversation shows the website submission, answered AI questions, staff answers, the AI draft, and emails sent through the message dialog. The Python worker reads the message, up to four sent replies, and staff answers through a read-only loopback API. The API accepts the credential for the active run on that message and does not provide database credentials to the worker or model.

Apply `096_add_website_ai_guidance_and_actions.sql` to enable staff-approved email changes, service ticket creation, and reusable guidance. For a verified linked account, staff can review and apply Jolyne’s suggestions or open an action manually. Tickets use the normal duplicate check, ticket history, and audit trail. They open unassigned for the service team.

Every staff answer is saved with its website message. Staff can mark a general text answer as reusable guidance for similar cases. This saves it to the support guidance table, where the assistant can look it up alongside the current conversation. Keep customer-specific details in the conversation. Incoming Gmail replies are outside this history. Clear reports of a device connected without internet access go to Inkling. For an initial report with no conflicting case details, Jolyne can show a basic troubleshooting draft if Inkling fails to finish.
