# آزمون سرتاسری ثبت Data Plane Source

این آزمون مسیر واقعی ثبت Source را در محیط تست به هم متصل می‌کند:

1. ایجاد Account و Worker آزمایشی در D1.
2. ثبت Source و کلید عمومی Ed25519 با `beginDataPlaneSourceEnrollment` و صدور Challenge.
3. امضای درخواست Provisioner با کلید موقت آزمایشی و ارسال آن به `worker.fetch`.
4. احراز هویت درخواست، کنترل Replay و امضای Challenge توسط مسیر Worker.
5. تحویل امضای Worker به `completeDataPlaneKeyChallenge` و تأیید آن در D1.
6. بررسی وضعیت نهایی Source و کلید به‌صورت `active` و Challenge به‌صورت `verified`.

## محدوده و محدودیت

- D1 و Durable Object فقط bindingهای محیط تست هستند.
- کلیدها موقت و مخصوص آزمون‌اند؛ کلید واقعی Provisioner یا Worker ساخته یا توزیع نمی‌شود.
- هیچ API واقعی Cloudflare فراخوانی نمی‌شود و هیچ منبع حساب Cloudflare تغییر نمی‌کند.
- این آزمون، مسیر نرم‌افزاری D1 تا Worker و بازگشت امضا را بررسی می‌کند؛ Provisioning واقعی Secret در Cloudflare، استقرار Workerهای جداگانه، و عبور ترافیک مشتری را اثبات نمی‌کند.
- هیچ Production binding، Cron، migration زنده یا feature flag فعال نمی‌شود.
