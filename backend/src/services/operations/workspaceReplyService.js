const { retrieveCrossDocumentContext } = require('../rag/crossRagService');
const { buildWorkspaceSupportPrompt } = require('../llm/promptBuilderService');
const {
  generateAiSupportResponse,
  hasCustomGenerator,
} = require('../llm/geminiService');
const { classifyIntentAndExpandQueries } = require('./workspaceIntentRouter');
const { runBoundedReActLoop } = require('./reactAgentService');

async function generateWorkspaceCustomerReply({
  workspace,
  customerMessage,
  customerContext = {},
  conversationHistory = [],
  sessionId = null,
}) {
  if (!hasCustomGenerator()) {
    const engine = require('../engine');
    return engine.generateWorkspaceCustomerReply({
      workspace,
      customerMessage,
      customerContext,
      conversationHistory,
      sessionId,
    });
  }

  const queryParts = [
    ...conversationHistory.slice(-5).map((message) => message.content),
    customerMessage,
    customerContext.customer_name,
    customerContext.customer_email,
    customerContext.reference_id,
  ].filter((value) => typeof value === 'string' && value.trim());
  const retrievedContext = await retrieveCrossDocumentContext({
    businessId: workspace.id,
    queryText: queryParts.join('\n'),
    topK: 6,
    rowTopK: 5,
    customerContext,
  });
  const promptText = buildWorkspaceSupportPrompt({
    workspace,
    retrievedContext,
    customerMessage,
    customerContext,
    conversationHistory: conversationHistory.slice(-5),
  });
  const aiResponse = await generateAiSupportResponse(promptText);
  return {
    aiResponse,
    retrievedContext,
    suggestion: aiResponse.suggestions[0],
  };
}

module.exports = {
  generateWorkspaceCustomerReply,
};
