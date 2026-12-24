# آزمون یکپارچه مسیر Challenge در Worker Entry Point

**هدف:** اثبات مسیر موفق از ورودی Worker تا احراز هویت Provisioner، کنترل replay، resolve تنظیمات اعتماد و امضای Challenge.

## پوشش

- فعال‌سازی Feature Gate فقط در محیط تست و برای همان درخواست.
- استفاده از کلیدهای Ed25519 موقت و غیرقابل‌استخراج برای عملیات امضا.
- استفاده از Durable Object replay namespace محیط تست.
- امضای درخواست Provisioner روی روش، مسیر، audience، شناسه‌ها، timestamp، nonce و hash بدنه خام.
- عبور از `worker.fetch` و resolver واقعی Runtime.
- بررسی پاسخ 200 و وجود صرفاً امضای Challenge.
- اعتبارسنجی امضای بازگشتی با کلید عمومی متناظر.

## مرزهای عملیاتی

- این تست هیچ مقدار یا binding را در پیکربندی Production اضافه نمی‌کند.
- کلیدها در طول تست تولید می‌شوند و برای Production استفاده نمی‌شوند.
- تست هیچ درخواست شبکه‌ای به Cloudflare API نمی‌فرستد و هیچ منبع واقعی Cloudflare را تغییر نمی‌دهد.
- این آزمون، راه‌اندازی واقعی Secret در Cloudflare یا فعال‌سازی Production را اثبات نمی‌کند.
- PR همچنان Draft و ادغام‌نشده باقی می‌ماند.
