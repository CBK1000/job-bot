# Mistral as an AI provider: optional, and not free

**Status: inactive.** The bot supports Mistral, but Mistral's Free plan no longer includes API access.
Using the API now needs a paid "pay-as-you-go" setup with a payment method. A test call with a key from a
Free-plan account returned HTTP 402 ("no API budget").

You do not need it. The fallback chain already works without it:

1. Gemini (9 keys, rotating)
2. Mistral (skipped unless the key works)
3. NVIDIA (free key, set up: see `SETUP_NVIDIA.md`)
4. Groq (skipped: returns 403 from this network)
5. Local Ollama model (last resort, weak)

## If you ever want it anyway

1. Go to https://console.mistral.ai and open **Billing**.
2. Enable pay-as-you-go and add a payment method. Set a low spending limit first. Cost is
   small for `mistral-small-latest` (cents per day at this bot's volume), but it is real money.
3. Create a key under **API Keys** and put it in `.env`:

       MISTRAL_API_KEY=your_key
       MISTRAL_MODEL=mistral-small-latest

4. Test:

       node -e "require('./llm').callMistral('Reply with JSON {\"ok\":true}').then(console.log).catch(e=>console.log('ERR',e.message))"

   You should see `{ ok: true }`. An HTTP 402 means billing is not active yet.

Never paste keys into chat. If a key has been exposed, revoke it in the Mistral console and create a new one.
