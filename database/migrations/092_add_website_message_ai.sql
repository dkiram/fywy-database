CREATE TABLE public.website_message_ai (
    message_id BIGINT PRIMARY KEY REFERENCES public.website_contact_messages(message_id) ON DELETE CASCADE,
    state JSONB NOT NULL CHECK (
        state ? 'status' AND state->>'status' IN ('working', 'question', 'draft', 'review', 'failed')
    ),
    answers JSONB NOT NULL DEFAULT '[]' CHECK (jsonb_typeof(answers) = 'array'),
    run_id UUID NOT NULL,
    run_until TIMESTAMPTZ NOT NULL
);

CREATE INDEX website_message_replies_sent_by_message_idx
    ON public.website_message_replies (message_id, sent_at DESC, request_id DESC)
    WHERE sent_at IS NOT NULL;
