# آزمون‌های امنیتی یکپارچهٔ مسیر Challenge در Worker Entry Point

**هدف:** بررسی رفتار fail-closed مسیر داخلی Challenge از ورودی اصلی Worker، نه فقط از تابع Handler.

## پوشش

- ارسال دوبارهٔ همان درخواست امضاشده؛ درخواست دوم باید با 409 و `replay_detected` رد شود.
- تغییر امضای Ed25519 درخواست؛ درخواست باید با 401 و پاسخ عمومی `unauthorized` رد شود.
- حذف Secret binding کلید امضای Worker؛ Resolver باید fail-closed و با 503 پاسخ دهد.

## مرزهای عملیاتی

- کلیدهای آزمون در زمان اجرا و فقط برای تست تولید می‌شوند.
- Replay Durable Object فقط از binding محیط تست استفاده می‌کند.
- هیچ Secret، binding، migration یا feature flag برای Production اضافه یا فعال نمی‌شود.
- هیچ درخواست واقعی به Cloudflare API ارسال نمی‌شود و هیچ منبع واقعی Cloudflare تغییر نمی‌کند.
- این آزمون‌ها جایگزین بررسی Provisioning واقعی Secret یا تست عملیاتی Production نیستند.
- PR به‌صورت Draft و ادغام‌نشده باقی می‌ماند.
