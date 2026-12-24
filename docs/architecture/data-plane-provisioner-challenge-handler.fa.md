# قرارداد Handler امضای Challenge برای Provisioner

**وضعیت:** handler سرویس پیاده‌سازی شده و با آزمون Worker Runtime پوشش داده می‌شود؛ هنوز به Router متصل نیست.

## جریان درخواست

1. فقط `POST /internal/data-plane/key-challenge` پذیرفته می‌شود.
2. نوع محتوا باید JSON باشد و بدنه حداکثر ۸ KiB است؛ بدنه به‌صورت stream و با سقف حافظه خوانده می‌شود.
3. هویت Provisioner، Worker مقصد و key ID با مقادیر پیکربندی‌شده در سمت Worker تطبیق داده می‌شوند.
4. SHA-256 روی بایت‌های خام body محاسبه می‌شود؛ قبل از JSON parse یا normalization.
5. امضای Ed25519 درخواست با کلید عمومی Provisioner که از ورودی درخواست گرفته نمی‌شود بررسی می‌شود.
6. Nonce از طریق Durable Replay Store اتمیک claim می‌شود؛ خرابی Store به رد درخواست منجر می‌شود.
7. Challenge پس از احراز هویت parse می‌شود و source ID، Worker signing key ID و نسخه کلید باید دقیقاً با پیکربندی محلی Worker برابر باشند.
8. Challenge منقضی یا دارای TTL بیشتر از ۱۰ دقیقه رد می‌شود.
9. فقط امضای Challenge برگردانده می‌شود؛ هیچ کلید یا داده محرمانه‌ای در پاسخ قرار نمی‌گیرد.

## کنترل‌های امنیتی

- امضای درخواست شامل method، path+query و hash بدنه خام است.
- امضای درخواست به Provisioner ID، audience Worker ID و key ID مقید است.
- Replay protection با fail-closed و Durable Object پایدار انجام می‌شود.
- درخواست با body تغییرکرده، امضای نامعتبر، Nonce تکراری یا Replay Store غیرقابل‌دسترس رد می‌شود.
- بدنه محدود است و از خواندن نامحدود درخواست جلوگیری می‌شود.
- خطاها پاسخ‌های عمومی دارند و داده حساس یا بدنه Provider در پاسخ بازتاب نمی‌شود.
- Challenge به یک Source و یک نسخه مشخص از کلید Worker مقید است.

## مرزهای عمدی این PR

این PR فقط handler مستقل و تست‌های آن را اضافه می‌کند. هنوز:

- هیچ route در `src/index.ts` اضافه یا فعال نشده است؛
- هیچ Production Durable Object binding یا migration اضافه نشده است؛
- هیچ متغیر/Secret عملیاتی برای Provisioner یا Worker signing key پیکربندی نشده است؛
- هیچ کلید واقعی تولید یا توزیع نشده است؛
- هیچ حساب یا منبع واقعی Cloudflare تغییر نکرده است.

مرحله بعدی باید قرارداد bindingها و منبع پیکربندی قابل اعتماد را جداگانه بررسی کند؛ پس از آن می‌توان درباره mount کردن route تصمیم گرفت. این handler به‌تنهایی مرز عملیاتی Production نیست.
