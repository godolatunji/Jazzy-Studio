---
title: Azure EntraID Support
summary: Connect to databases hosted in Azure using SSO via EntraID
icon: material/cloud

---
# Connecting to Databases in Azure using Entra ID

Connecting to a database in Azure using Entra ID is straightforward once you're familiar with Azure's authentication methods. This guide outlines the three most common methods to connect to databases such as **MySQL**, **PostgreSQL**, and **MS SQL** via Entra ID.


## Authentication Methods

Jazzy Studio supports 2 methods for connecting to databases using EntraID:
1. Azure CLI based SSO authentication (recommended)
2. Service Principal authentication

If you've used any of these tools you'll likely be familiar with the workflows, nevertheless a walkthrough of each of these methods can be seen below.

Azure CLI authentication is recommended whenever possible.

!!! note "No browser-based SSO"
    Browser-based Azure AD SSO isn't available, because it relied on a hosted relay server. Use Azure CLI authentication instead: `az login` signs in through your browser too.

## Azure CLI Authentication

!!! info "MySQL, PostgreSQL and MS SQL Server Supported"
    Installation of the [Azure CLI](https://learn.microsoft.com/en-us/cli/azure/) is required.

Sign into azure using the Azure CLI, then use your authenticated session to access your database in Azure.

This is the most enterprise-friendly workflow as it does not require any third-party server, simply a pre-authenticated AZ client with the right permissions.

To start, make sure you have [installed the Azure CLI From Microsoft](https://learn.microsoft.com/en-us/cli/azure/?view=azure-cli-latest), and know how to use `az login` to sign into your Azure account.

If you're part of a large enterprise, they likely have documentation on how to do this.

### Steps

1. Open your terminal and log in to Azure by typing `az login` and following the prompts
2. Open Jazzy Studio and select/enter the database credentials you wish to connect to
3. Select **Azure CLI Authentication** as the authentication method.
3. Provide:
    - **Server**
    - **Database**
    - **Username**
    - Note: No password required!
5. Click 'connect'. This takes a few moments as Jazzy Studio asks for the temporary access key


### Tips
- If you are using EntraID group based authentication:
    - Use the group name as the username in Jazzy Studio
    - Authenticate in the Azure CLI using an account that is part of that group
    - Ensure that the group has a matching **AADUSER** on the database server
- If you created your **AADUSER** with an alias, ie `CREATE AADUSER '<reallylongupn>' as 'shortername'`, you may still need to use the `<reallylongupn>` as the username from within Jazzy Studio

### CLI path

The path to the `az` binary is detected automatically — common install locations are checked, including Homebrew. If it isn't found, click **Find** to retry or pick the binary manually with the file picker.

## Service Principal Authentication

!!! info "MS SQL Server Supported"

Service principals are best suited for automated services or non-interactive applications, but Jazzy Studio supports them in case they are your only option.

Azure CLI authentication is recommended whenever possible.



### Steps

1. [Create a Service Principal](https://learn.microsoft.com/en-us/azure/active-directory/develop/howto-create-service-principal-portal) in Azure.
2. Grant the Service Principal access to the database.
1. Open Jazzy Studio and select the database you wish to connect to.
3. Select **Service Principal** as the authentication method.
4. Provide:
    - **Server**
    - **Database**
    - **Tenant ID**
    - **Client ID**
    - **Client Secret**

!!! warning "Jazzy Studio does store this"
    Jazzy Studio **will** store your client ID and Secret in this authentication workflow.


## Troubleshooting

### Error: Login failed for user '<user>@<tenant>.onmicrosoft.com'

**Cause:**
This error occurs when the SSO-authenticated user is not mapped to a SQL database user.

**Solution:**

You need to explicitly create a user in SQL that maps to the Microsoft Entra identity.

📖 Reference: [Login failed for user - Microsoft Q&A](https://learn.microsoft.com/en-us/answers/questions/133709/login-failed-for-user)

**Fix Example (run in SQL):**
```sql
CREATE USER [<user>@<tenant>.onmicrosoft.com] FROM EXTERNAL PROVIDER;
ALTER ROLE db_datareader ADD MEMBER [<user>@<tenant>.onmicrosoft.com];
ALTER ROLE db_datawriter ADD MEMBER [<user>@<tenant>.onmicrosoft.com];
```

Ensure the user has necessary permissions within the target database.

---
