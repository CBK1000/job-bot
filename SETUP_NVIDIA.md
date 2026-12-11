# Add NVIDIA as a fallback AI provider (free key, about 5 minutes)

The bot already supports it. It only needs a key.

1. Go to https://build.nvidia.com and click **Login** (top right). Create a free NVIDIA account
   with your email and verify it. A phone number may be requested.
2. Open any model page, for example `meta/llama-3.3-70b-instruct`, and click **Get API Key**
   (or **Build with this NIM**, then **Generate API Key**).
3. Copy the key. It starts with `nvapi-` and is shown only once.
4. Open the `.env` file in the Job Bot folder in Notepad and add:

       NVIDIA_API_KEY=nvapi-paste_your_key_here
       NVIDIA_MODEL=meta/llama-3.3-70b-instruct

5. Save. No restart is needed.
6. Test from the Job Bot folder:

       node -e "require('./llm').callNvidia('Reply with JSON {\"ok\":true}').then(console.log).catch(e=>console.log('ERR',e.message))"

   You should see `{ ok: true }`.

Notes: the free tier is rate-limited and the limits are not published, so it is a fallback, not a
workhorse. Your prompts contain your CV and contact details; read NVIDIA's data terms if that matters
to you. Never paste the key anywhere except `.env`.
