ALTER TABLE connections ADD COLUMN oauth_models text[] CHECK (oauth_models IS NULL OR provider='openai-chatgpt');
