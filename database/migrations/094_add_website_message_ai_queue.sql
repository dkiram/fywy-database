ALTER TABLE public.website_contact_messages
    ADD COLUMN ai_customer_id INTEGER REFERENCES public.customers(customer_id) ON DELETE SET NULL,
    ADD COLUMN ai_customer_verified_by BIGINT REFERENCES public.employees(employee_id) ON DELETE SET NULL,
    ADD COLUMN ai_customer_verified_at TIMESTAMPTZ;

ALTER TABLE public.website_message_ai
    DROP CONSTRAINT website_message_ai_state_check,
    ADD CONSTRAINT website_message_ai_state_check CHECK (
        state ? 'status' AND state->>'status' IN ('queued', 'working', 'question', 'draft', 'review', 'failed')
    ),
    ADD COLUMN worker_lane TEXT NOT NULL DEFAULT 'routine' CHECK (worker_lane IN ('routine', 'service')),
    ADD COLUMN lookup_tools TEXT[] NOT NULL DEFAULT '{}',
    ADD COLUMN attempts INTEGER NOT NULL DEFAULT 0;

CREATE INDEX website_message_ai_queue_idx
    ON public.website_message_ai (worker_lane, run_until, message_id)
    WHERE state->>'status' IN ('queued', 'working');
