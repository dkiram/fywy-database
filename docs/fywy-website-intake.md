# FYWY website intake on the NAS

The public website sends both forms to the SPCL API through its own Nginx service. Staff work applications under **Applications → Website** and read contact submissions under **Website Messages**. Website applications also appear in the existing installation and decision history views as applicable.

Fygaro's payment-button hook sends successful payments to `POST /api/website/fygaro`. The API checks the signature against the configured key ID and secret, then matches the signed payment's `reference` with the reference entered by the applicant. It checks the amount against the installation fee in that currency and reserves each reference for one application. A payment can arrive before or after the application. Missing, already-used, and underpaid references display **Invalid ref number**. Staff can correct a pending reference or decline an application. Dispatch and activation become available after verification. Fygaro verification stores evidence separately from the counter-payment ledger.

## Cutover

1. Set `FYGARO_WEBHOOK_KEY_ID` and `FYGARO_WEBHOOK_SECRET` on the NAS in `.env.production`. Set the three `FYGARO_*_FEE_USD` variables to the minimum USD installation amounts approved for each service. Empty USD minimums leave USD references unverified for the corresponding service. Optionally set `EMAILVALIDATION_API_KEY` to keep the existing mailbox verification.
2. Apply migration `088_add_website_intake.sql` through the standard migration workflow, then rebuild the API and staff app. Copy the public HTML, image files and `assets/` from the updated website checkout into `${SPCL_DATA_ROOT}/website` on the NAS.
3. Run `docker compose -f docker-compose.prod.yml --env-file .env.production --profile website up -d website` from the NAS checkout. Configure the public Cloudflare Tunnel hostname to use `http://website:8080`. Test on a staging hostname before routing `fywycable.com` and `www.fywycable.com` to the service.
4. In the Fygaro payment button dashboard, point the JMD and USD button hooks to the public HTTPS URL ending in `/api/website/fygaro`. Check any existing hook integrations before replacing their URL. Confirm with a signed delivery that the form's **External Reference Number** is the webhook's `reference` field for both buttons.
5. Submit a contact message and check **Website Messages**. Submit an application with an unmatched reference and check its badge and available actions. Then verify with a test payment that the badge changes and dispatch and activation become available. Follow the same checks after rerouting the live website hostname. Keep the mail and domain verification DNS records in place.

References from payments made before the new hook was configured need a trusted Fygaro record delivered to the new endpoint before they can be verified. The existing Airtable records can be retained for historical lookups.

[Fygaro payment-button hook documentation](https://help.fygaro.com/en-us/article/payment-button-hook-1wkui1k/)
