# اتصال نوعی Credential Keyring به Worker Environment

## دامنه

این تغییر فقط قرارداد TypeScript مربوط به Worker Entry را به Runtime Factory اضافه می‌کند. محیط Worker اکنون سه ورودی اختیاری مربوط به احراز هویت Credential را از طریق نوع مشترک می‌شناسد:

- `DB`
- `VIRAN_CREDENTIAL_ENCRYPTION_KEYRING`
- `VIRAN_CREDENTIAL_LOOKUP_KEYRING`

دو Secret فقط نام قراردادی هستند؛ این PR هیچ مقدار یا Secret واقعی ایجاد نمی‌کند.

## رفتار و مرزهای ایمنی

- `ScheduledRuntimeBindings` نوع `VlessCredentialRuntimeBindings` را گسترش می‌دهد تا مصرف‌کننده داخلی آینده بتواند Factory اعتبارسنجی‌شده را با همان bindings بسازد.
- هیچ Resolver در درخواست‌های فعلی ساخته یا اجرا نمی‌شود.
- هیچ Route جدیدی اضافه نمی‌شود و مسیرهای Telegram، Health و challenge تغییر رفتاری ندارند.
- نبود DB یا هر Keyring همچنان باعث می‌شود Factory مقدار `null` بدهد؛ fallback یا کلید پیش‌فرض وجود ندارد.
- هیچ Secret، D1 binding تازه، migration، Durable Object binding، webhook، cron، Worker deployment یا منبع Cloudflare ایجاد/تغییر داده نمی‌شود.
- این تغییر به‌تنهایی VLESS را فعال نمی‌کند و هیچ ترافیک مشتری را نمی‌پذیرد.

## اعتبارسنجی

CI باید TypeScript و تست‌های Runtime موجود را روی همین SHA اجرا کند. گام بعدی، پیش از هر Route داخلی، بازبینی مستقل قرارداد صدور Credential و سازگاری نسخه‌های Encryption/Lookup با این Keyringها است.
