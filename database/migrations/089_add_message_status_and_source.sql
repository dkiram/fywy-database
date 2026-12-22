ALTER TABLE public.website_contact_messages
    ADD COLUMN status TEXT NOT NULL DEFAULT 'new'
        CHECK (status IN ('new', 'replied', 'follow_up', 'done')),
    ADD COLUMN source TEXT NOT NULL DEFAULT 'website'
        CHECK (source IN ('website', 'airtable'));

CREATE INDEX website_contact_messages_chronological_idx
    ON public.website_contact_messages (submitted_at DESC, message_id DESC);
