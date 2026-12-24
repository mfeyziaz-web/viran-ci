# قرارداد Gate مسیر Challenge برای Provisioner

**وضعیت:** مسیر به Worker entrypoint متصل شده، اما به‌صورت پیش‌فرض خاموش است و بدون تنظیمات اعتماد معتبر، fail-closed عمل می‌کند.

## مسیر و کلید فعال‌سازی

مسیر داخلی:

`POST /internal/data-plane/key-challenge`

این مسیر فقط زمانی به handler می‌رسد که مقدار پیکربندی Worker دقیقاً برابر `true` باشد:

`VIRAN_DP_PROVISIONER_CHALLENGE_ENABLED=true`

در نبود این مقدار یا هر مقدار دیگر، مسیر مانند مسیر ناشناخته با پاسخ 404 پنهان می‌ماند.

## رفتار هنگام فعال‌سازی

پس از فعال‌سازی صریح، Worker ابتدا resolver تنظیمات Runtime را اجرا می‌کند. در صورت نبودن هر شناسه pin‌شده، کلید عمومی Provisioner، کلید خصوصی امضای Worker یا Durable Replay namespace، پاسخ عمومی 503 صادر می‌شود و handler اجرا نمی‌شود.

در صورت آماده بودن dependencyها، درخواست به handler احراز هویت‌شده موجود تحویل داده می‌شود. handler همچنان امضای Ed25519، audience، nonce، hash بدنه، Source و نسخه کلید را کنترل می‌کند.

## آزمون‌های این مرحله

- مسیر بدون feature flag باید 404 بدهد.
- مسیر با feature flag ولی بدون تنظیمات اعتماد باید 503 بدهد.
- تست‌های مستقل handler، صحت امضا و replay را پوشش می‌دهند.

## مرزهای عملیاتی

- این تغییر هیچ مقدار feature flag را در پیکربندی Production تنظیم نمی‌کند.
- هیچ Worker Secret، binding یا Durable Object جدیدی برای Production تعریف نشده است.
- هیچ migration یا deployment اجرا نمی‌شود.
- مسیر در Production تا زمان پیکربندی مستقل و تأییدشده همچنان غیرفعال می‌ماند.
- Deploy Guard بدون تغییر باقی می‌ماند.
- هیچ منبع واقعی Cloudflare تغییر نکرده است.
