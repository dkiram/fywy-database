-- Only the website intake endpoint opts new submissions into automatic replies.
ALTER TABLE public.website_contact_messages ADD COLUMN autonomous_reply boolean NOT NULL DEFAULT false;
ALTER TABLE public.website_message_staff_actions ADD COLUMN by_jolyne boolean NOT NULL DEFAULT false;
ALTER TABLE public.website_message_replies
    ADD COLUMN automatic_kind text CHECK (automatic_kind IN ('acknowledgement', 'reply')),
    ADD COLUMN delivery_state text CHECK (delivery_state IN ('pending','sending','sent','review','cancelled')),
    ADD COLUMN delivery_started_at timestamptz,
    ADD CONSTRAINT website_reply_delivery_pair CHECK ((automatic_kind IS NULL) = (delivery_state IS NULL));
CREATE UNIQUE INDEX website_one_automatic_reply_kind
    ON public.website_message_replies(message_id, automatic_kind) WHERE automatic_kind IS NOT NULL;
CREATE INDEX website_automatic_mail_queue ON public.website_message_replies(created_at)
    WHERE delivery_state IN ('pending','sending');
ALTER TABLE public.website_message_ai DROP CONSTRAINT website_message_ai_state_check,
    ADD CONSTRAINT website_message_ai_state_check CHECK (state ? 'status' AND
       state->>'status' IN ('queued','working','question','draft','review','failed','sending','sent'));
