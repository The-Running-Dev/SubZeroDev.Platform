<#--
  The branded layout every HTML email of this theme is wrapped in. Tables and inline styles only,
  because mail clients drop <style> blocks and most of CSS layout. `preheader` is the line a mail
  client shows beside the subject in the inbox; templates that do not pass one show none.
-->
<#macro emailLayout preheader="">
<!DOCTYPE html>
<html lang="${locale.language}" dir="${(ltr)?then('ltr','rtl')}">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="light">
<meta name="supported-color-schemes" content="light">
<title>${subject}</title>
</head>
<body style="margin:0;padding:0;background-color:#eef0f6;">
<#if preheader?has_content>
<div style="display:none;max-height:0;overflow:hidden;opacity:0;color:#eef0f6;font-size:1px;line-height:1px;">${preheader}</div>
</#if>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="background-color:#eef0f6;">
<tr><td align="center" style="padding:32px 16px;">
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="max-width:560px;">
    <tr><td style="background-color:#07134a;border-radius:12px 12px 0 0;padding:22px 32px;font-family:'Segoe UI',Roboto,Helvetica,Arial,sans-serif;">
      <span style="font-size:22px;font-weight:700;letter-spacing:0.5px;color:#fff2b6;">${msg("brandName")}</span>
      <span style="font-size:12px;font-weight:600;letter-spacing:2px;text-transform:uppercase;color:#31e6e2;padding-left:8px;">${msg("brandTagline")}</span>
    </td></tr>
    <tr><td style="background-color:#ffffff;border-radius:0 0 12px 12px;padding:32px;font-family:'Segoe UI',Roboto,Helvetica,Arial,sans-serif;font-size:16px;line-height:1.6;color:#1d2440;">
      <#nested>
    </td></tr>
    <tr><td style="padding:20px 32px 0;font-family:'Segoe UI',Roboto,Helvetica,Arial,sans-serif;font-size:12px;line-height:1.5;color:#68729f;text-align:center;">
      ${msg("emailFooter")}
    </td></tr>
  </table>
</td></tr>
</table>
</body>
</html>
</#macro>
