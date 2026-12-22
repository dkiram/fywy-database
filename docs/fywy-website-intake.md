# FYWY website intake

Netlify hosts `fywycable.com`. Its website checkout proxies application and contact POST requests to `intake.fywycable.com` through `_redirects`. A path-limited Cloudflare Tunnel sends both forms and the Fygaro webhook to the NAS Nginx service, which forwards those requests to the SPCL API. Staff work applications under **Applications → Website** and read contact submissions under **Operations → Messages**. Admin and Head Office can open the messages page.

The JMD Fygaro payment link sends successful payments to `POST https://intake.fywycable.com/api/website/fygaro`. The API checks the webhook signature, then matches the signed payment's `reference` and installation amount against the application. The JMD minimums come from the package catalog: J$4,500 for Cable Only, J$7,000 for Internet Only, and J$11,000 for Cable + Internet. Payment events can arrive before or after the application. Missing, already-used, and underpaid references display **Invalid ref number**. Staff can correct a pending reference or decline it. Dispatch and activation unlock after verification.

## Operations

- Keep migration `088_add_website_intake.sql` applied. Set `FYGARO_WEBHOOK_KEY_ID` and `FYGARO_WEBHOOK_SECRET` in the NAS `.env.production` to match the default payment webhook credential in Fygaro. Recreate the API container after a rotation. Set `EMAILVALIDATION_API_KEY` to enable mailbox verification.
- Start the NAS proxy with `docker compose -f docker-compose.prod.yml --env-file .env.production --profile website up -d --no-deps website`. The public tunnel route must point to `http://website:8080` and match only `^/api/website/(applications|contact|fygaro)$`. The main website and its DNS continue to use Netlify.
- A public unsigned webhook request should return HTTP 401. A signed empty webhook should return HTTP 400 and create no payment record. Empty requests to both Netlify form routes should return the corresponding NAS form validation error.
- Leave the USD button unconnected until the USD amounts are approved. The API supports `FYGARO_CABLE_FEE_USD`, `FYGARO_INTERNET_FEE_USD`, and `FYGARO_COMBO_FEE_USD` for those minimums.
- Payments made before the new hook was configured need a trusted Fygaro record delivered to the new endpoint before their references can be verified. Historical contact submissions can be imported with `database/scripts/import_airtable_messages.py`. The importer reads the six-column Airtable TSV, interprets dates in Jamaica time, and skips exact duplicates. Staff can filter the inbox by New, Replied, Follow up, Done, or Spam.

[Fygaro payment-button hook documentation](https://help.fygaro.com/en-us/article/payment-button-hook-1wkui1k/) · [Netlify proxy documentation](https://docs.netlify.com/manage/routing/redirects/rewrites-proxies/)
