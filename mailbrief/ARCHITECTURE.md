# MailBrief Architecture & Technical Workflows

This document describes the architectural flow, component relationships, and execution models of the MailBrief application.

---

## 1. System Architecture

To ensure API keys remain secure and hidden from client-side network inspectors, **all AI summarization operations are proxied through the Node.js backend**. Direct client-side calls to the Gemini API are deprecated.

```mermaid
graph TD
    subgraph Client [Client Browser (React + Vite)]
        UI[Main App Shell]
        SubComponents[Header / InputView / SummariesView / SettingsDrawer / EmailDetailModal]
        AuthC[Connection Manager]
        EmailC[Email Retrieval State]
    end

    subgraph Server [Backend Node.js Server]
        API[Express API]
        OAuthClient[Google OAuth2 Client]
        GmailService[Gmail API Service]
        TokenStore[(token.json)]
        AIProxy[Gemini AI Proxy Service]
        ConcurrentPool[mapLimit Parallel Pool]
    end
    
    subgraph External [External Services]
        GoogleOAuth[Google OAuth Server]
        GmailAPI[Google Gmail API]
        GeminiAPI[Google Gemini API]
    end

    %% Client internal links
    UI --> SubComponents
    UI --> AuthC
    UI --> EmailC

    %% Client to Server links
    AuthC -- "GET /api/auth/status" --> API
    EmailC -- "GET /api/emails" --> API
    EmailC -- "POST /api/summarize" --> API

    %% Server Internal links
    API --> OAuthClient
    API --> GmailService
    API --> AIProxy
    GmailService --> ConcurrentPool
    AIProxy --> ConcurrentPool
    OAuthClient <--> TokenStore

    %% Server to External links
    OAuthClient <--> GoogleOAuth
    GmailService <--> GmailAPI
    AIProxy -- "HTTP POST (Secure Key)" --> GeminiAPI
```

---

## 2. Core Application Workflow

The sequence diagram below displays the concurrent fetching of Gmail contents and server-side parallel execution of AI summarization models.

```mermaid
sequenceDiagram
    autonumber
    actor User
    participant React as Frontend (React + Vite)
    participant Server as Backend (Node.js + Express)
    participant Google as Google APIs (Gmail / OAuth)
    participant Gemini as Gemini API (Google AI)

    %% Authentication Flow
    rect rgb(30, 30, 40)
        Note right of User: Phase 1: OAuth Authentication
        User->>React: Open Application
        React->>Server: GET /api/auth/status
        Server-->>React: { authenticated: false }
        
        User->>React: Click "Connect Gmail"
        React->>Server: GET /api/auth/url
        Server-->>React: { url: "https://accounts.google.com/..." }
        React->>Google: Redirect user for consent
        Google-->>Server: GET /oauth2callback?code=...
        Server->>Google: Exchange code for auth token
        Google-->>Server: Access & Refresh Tokens
        Server->>Server: Save tokens to token.json
        Server-->>React: Redirect to /?auth_success=true
        React->>React: Set authenticated: true
    end

    %% Email Fetching Flow
    rect rgb(30, 40, 30)
        Note right of User: Phase 2: Concurrent Email Fetching
        User->>React: Click "Get My Email Summaries"
        React->>Server: GET /api/emails?count=X&category=Y
        Server->>Server: Verify token.json
        Server->>Google: GET /messages (Fetch IDs list)
        Google-->>Server: List of message IDs
        
        Note over Server,Google: Concurrency Loop: Fetch details for 10 emails in parallel
        par Message 1 to 10
            Server->>Google: GET /messages/{id} (Fetch body & snippet)
            Google-->>Server: Email JSON payload
        end
        
        Server->>Server: Filter, sanitize body text & sort chronologically
        Server-->>React: Return Array of Emails
    end

    %% AI Summarization Flow
    rect rgb(40, 30, 40)
        Note right of User: Phase 3: Server-Side AI Summarization
        React->>Server: POST /api/summarize (Headers: x-gemini-key, Body: emails)
        
        Note over Server,Gemini: Concurrency Loop: Summarize 5 emails in parallel
        par Email 1 to 5
            Server->>Server: Check gemma-4-31b-it call rate (limit: 10 calls/min)
            alt Calls in last 60 seconds < 10
                Server->>Gemini: POST generateContent (Use gemma-4-31b-it)
            else Calls in last 60 seconds >= 10
                Server->>Gemini: POST generateContent (Use gemma-4-26b-a4b-it)
            end
            
            Gemini-->>Server: Structured JSON Response
        end
        
        Server-->>React: Return array of Summaries
        React->>React: Save checkbox selections in localStorage
        React-->>User: Display summaries, action checkmarks, and viewer modal
    end
```

---

## 3. The Backend Concurrency & Fallback Strategy

When a client requests summarization, the Express server parses the request and initiates concurrent parallel processing.

```mermaid
flowchart TD
    Start([POST /api/summarize]) --> Auth{API Key present?}
    Auth -- No --> FallbackSnippet([Trigger Raw Snippet Fallback])
    Auth -- Yes --> Concurrency[mapLimit: Process up to 5 emails in parallel]
    
    Concurrency --> RateCheck{gemma-4-31b-it calls in last 60s >= 10?}
    
    RateCheck -- No --> M1{Attempt Model: gemma-4-31b-it}
    RateCheck -- Yes --> M2{Attempt Model: gemma-4-26b-a4b-it}
    
    M1 -- Success --> Success([Conform JSON Schema & Return])
    M1 -- Error --> LocalSnippet([Fallback: Return snippet content])
    M1 -- 400/403 (Invalid Key) --> Critical([Abort and Throw Auth Error])
    
    M2 -- Success --> Success
    M2 -- Error --> LocalSnippet
    M2 -- Critical --> Critical
```

* **Structured Output Schema**: During standard summarization requests, the backend enforces a schema config payload containing fields: `summary` (string), `priority` (`HIGH`, `MEDIUM`, `LOW`), `keyPoints` (array of strings), and `actions` (array of objects containing `person` and `task`). If a model fails to support structured schemas, the backend queries the model in raw JSON mode and extracts data using curly brace substring indexing.
* **Error Handling**: A general API fail (such as a bad API key or Google rate limits) triggers a clean fallback on the client interface to render local email snippets directly, ensuring the UI remains usable under all conditions.

