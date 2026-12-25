<#--
  The enrolment email: what `invite`, `resend` and `reset` send (src/members.ts, execute-actions-email).
  One template serves an invitation and a reset, because Keycloak tells the template neither apart, so
  the reset gets one line of its own. Steps follow the actions the link asks for, in its order.
-->
<#import "template.ftl" as layout>
<@layout.emailLayout preheader=msg("executeActionsPreheader")>
<h1 style="margin:0 0 20px;font-size:24px;line-height:1.3;font-weight:700;color:#07134a;">${msg("executeActionsHeading")}</h1>
<p style="margin:0 0 12px;">${msg("executeActionsGreeting", user.username)}</p>
<p style="margin:0 0 28px;">${msg("executeActionsIntro")}</p>

<table role="presentation" cellpadding="0" cellspacing="0" border="0" style="margin:0 0 32px;">
<tr><td align="center" bgcolor="#ffb000" style="border-radius:8px;">
  <a href="${link}" target="_blank" rel="noopener" style="display:inline-block;padding:14px 28px;font-size:16px;font-weight:700;color:#07134a;text-decoration:none;border-radius:8px;">${msg("executeActionsButton")}</a>
</td></tr>
</table>

<#if requiredActions?? && requiredActions?has_content>
<h2 style="margin:0 0 12px;font-size:17px;font-weight:700;color:#07134a;">${msg("executeActionsStepsHeading")}</h2>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="margin:0 0 24px;">
<#list requiredActions as action>
<#assign stepKey = "requiredActionStep." + action>
<#assign step = msg(stepKey)>
<tr>
  <td valign="top" width="36" style="padding:2px 12px 14px 0;">
    <div style="width:26px;height:26px;border-radius:13px;background-color:#e6fbfa;color:#07134a;font-size:14px;font-weight:700;line-height:26px;text-align:center;">${action?counter}</div>
  </td>
  <td valign="top" style="padding:0 0 14px;"><strong style="color:#07134a;">${msg("requiredAction." + action)}</strong><#if step != stepKey><br>${step}</#if></td>
</tr>
</#list>
</table>
</#if>

<p style="margin:0 0 16px;padding:12px 16px;background-color:#f4f6fb;border-left:4px solid #31e6e2;border-radius:4px;">${msg("executeActionsUsername", user.username)}</p>
<p style="margin:0 0 16px;">${msg("executeActionsExpiry", linkExpirationFormatter(linkExpiration))}</p>
<#assign homeUrl = msg("homeUrl")>
<#if homeUrl?has_content && homeUrl != "homeUrl">
<p style="margin:0 0 16px;">${msg("executeActionsReturn")}<br>
<a href="${homeUrl}" target="_blank" rel="noopener" style="color:#1b6ea8;word-break:break-all;">${homeUrl}</a></p>
</#if>
<p style="margin:0 0 16px;color:#4a5378;font-size:14px;">${msg("executeActionsReset")}</p>
<p style="margin:0 0 24px;color:#4a5378;font-size:14px;">${msg("executeActionsIgnore")}</p>

<p style="margin:0;padding-top:16px;border-top:1px solid #e3e6f0;color:#68729f;font-size:13px;">${msg("executeActionsLinkFallback")}<br>
<a href="${link}" target="_blank" rel="noopener" style="color:#1b6ea8;word-break:break-all;">${link}</a></p>
</@layout.emailLayout>
