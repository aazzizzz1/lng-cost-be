function withReferenceProjectName(cost, project = cost.project) {
  const isOwnReference = project?.kategori === 'Auto-generated' &&
    (cost.referenceProjectId == null || cost.referenceProjectId === cost.projectId);
  return {
    ...cost,
    referenceProjectName: isOwnReference
      ? project.name
      : cost.referenceProjectName || cost.referenceProject?.name || null,
  };
}

module.exports = { withReferenceProjectName };
