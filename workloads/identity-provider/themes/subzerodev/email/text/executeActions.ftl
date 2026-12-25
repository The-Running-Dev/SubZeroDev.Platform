<#ftl output_format="plainText">
<#-- The plain-text twin of html/executeActions.ftl. The link stands on a line of its own, so a mail
     client that only links bare URLs still makes it clickable. -->
${msg("executeActionsHeading")}

${msg("executeActionsGreeting", user.username)}

${msg("executeActionsIntro")}

${msg("executeActionsButton")}:
${link}

<#if requiredActions?? && requiredActions?has_content>
${msg("executeActionsStepsHeading")}:
<#list requiredActions as action>
<#assign stepKey = "requiredActionStep." + action>
<#assign step = msg(stepKey)>
${action?counter}. ${msg("requiredAction." + action)}<#if step != stepKey>. ${step}</#if>
</#list>

</#if>
${msg("executeActionsUsername", user.username)}

${msg("executeActionsExpiry", linkExpirationFormatter(linkExpiration))}

<#assign homeUrl = msg("homeUrl")>
<#if homeUrl?has_content && homeUrl != "homeUrl">
${msg("executeActionsReturn")}
${homeUrl}

</#if>
${msg("executeActionsReset")}

${msg("executeActionsIgnore")}

--
${msg("emailFooter")}
